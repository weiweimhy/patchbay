import React, { memo, useEffect, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  MessagesSquare,
  Search,
  X
} from 'lucide-react'
import { formatSessionTagTooltip, RECOMMENDED_SESSION_TAGS } from '@shared/sessionTags'
import type { Session } from '@shared/types'
import { stripInternalSessionTags } from '../../utils/chatSelectionHelpers'
import { pushModalEscape } from '../../utils/modalEscapeStack'
import type { SessionWorktreeBadge } from '../../utils/worktreeHelpers'

export interface ChatExportOptions {
  includeThinking: boolean
  includeToolCalls: boolean
  includeUsageHeader: boolean
}

export interface ChatHeaderBarProps {
  session: Session
  worktreeBadge?: SessionWorktreeBadge | null
  worktreePath?: string | null
  onCopyWorktreePath?: () => void
  onOpenWorktreeManager?: () => void
  messageCount: number
  isStreamingOrSending: boolean
  canSaveExportToHostDisk: boolean
  saveExportToHostDiskReason?: string | null
  tagsOpen: boolean
  exportOpen: boolean
  searchOpen: boolean
  onToggleTags: () => void
  onCloseTags: () => void
  onCloseExport: () => void
  onToggleSearch: () => void
  onUpdateSession: (
    sessionId: string,
    patch: { title?: string; tags?: string[] }
  ) => Promise<unknown>
  onShowNotice: (tone: 'success' | 'error', message: string, autoHideMs?: number) => void
  onExport: (saveToDisk: boolean, opts: ChatExportOptions) => Promise<void>
  activityToggleBtnRef: React.RefObject<HTMLButtonElement | null>
  subagentPanelOpen: boolean
  activityActiveCount: number
  activityTotalCount: number
  activityHasLiveWork: boolean
  onToggleSubagentPanel: () => void
  sideChatOpen: boolean
  sideChatIsSending: boolean
  sideChatMsgCount: number
  onToggleSideChat: () => void
  hasAnyProcessDetails: boolean
  globalProcessCollapsed: boolean
  onToggleGlobalProcessFold: () => void
  searchBar?: React.ReactNode
}

export const ChatHeaderBar: React.FC<ChatHeaderBarProps> = memo(
  ({
    session,
    worktreeBadge,
    worktreePath,
    onCopyWorktreePath,
    onOpenWorktreeManager,
    messageCount,
    isStreamingOrSending,
    canSaveExportToHostDisk,
    saveExportToHostDiskReason,
    tagsOpen,
    exportOpen,
    searchOpen,
    onToggleTags,
    onCloseTags,
    onCloseExport,
    onToggleSearch,
    onUpdateSession,
    onShowNotice,
    onExport,
    activityToggleBtnRef,
    subagentPanelOpen,
    activityActiveCount,
    activityTotalCount,
    activityHasLiveWork,
    onToggleSubagentPanel,
    sideChatOpen,
    sideChatIsSending,
    sideChatMsgCount,
    onToggleSideChat,
    hasAnyProcessDetails,
    globalProcessCollapsed,
    onToggleGlobalProcessFold,
    searchBar
  }) => {
    const headerPopoverRootRef = useRef<HTMLDivElement | null>(null)
    const [editingTitle, setEditingTitle] = useState(false)
    const [titleDraft, setTitleDraft] = useState('')
    const [tagDraft, setTagDraft] = useState('')
    const [tagSubmitting, setTagSubmitting] = useState(false)
    const [exportOpts, setExportOpts] = useState<ChatExportOptions>({
      includeThinking: false,
      includeToolCalls: true,
      includeUsageHeader: true
    })
    const titleComposingRef = useRef(false)
    const tagComposingRef = useRef(false)

    useEffect(() => {
      setEditingTitle(false)
      setTagDraft('')
    }, [session.id])

    useEffect(() => {
      if (!tagsOpen && !exportOpen) return
      const onPointerDown = (e: MouseEvent) => {
        if (headerPopoverRootRef.current && headerPopoverRootRef.current.contains(e.target as Node)) {
          return
        }
        onCloseTags()
        onCloseExport()
      }
      window.addEventListener('mousedown', onPointerDown, true)
      return () => {
        window.removeEventListener('mousedown', onPointerDown, true)
      }
    }, [tagsOpen, exportOpen, onCloseTags, onCloseExport])

    useEffect(() => {
      if (!tagsOpen && !exportOpen) return
      return pushModalEscape(() => {
        onCloseTags()
        onCloseExport()
      })
    }, [tagsOpen, exportOpen, onCloseTags, onCloseExport])

    const commitTitleRename = async () => {
      const trimmed = titleDraft.trim()
      setEditingTitle(false)
      if (trimmed && trimmed !== session.title) {
        try {
          await onUpdateSession(session.id, { title: trimmed })
        } catch (err) {
          onShowNotice(
            'error',
            `重命名会话失败：${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
    }

    const handleAddTag = async () => {
      if (tagSubmitting) return
      const normalized = tagDraft.trim().replace(/^#+/, '').trim()
      if (!normalized) return
      if (session.tags.includes(normalized)) {
        setTagDraft('')
        return
      }
      setTagSubmitting(true)
      try {
        await onUpdateSession(session.id, {
          tags: [...session.tags, normalized]
        })
        setTagDraft('')
      } catch (err) {
        onShowNotice(
          'error',
          `添加标签失败：${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setTagSubmitting(false)
      }
    }

    const handleRemoveTag = async (tagToRemove: string) => {
      try {
        await onUpdateSession(session.id, {
          tags: session.tags.filter((t) => t !== tagToRemove)
        })
      } catch (err) {
        onShowNotice(
          'error',
          `移除标签失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const handleTogglePresetTag = async (tag: string) => {
      if (tagSubmitting) return
      setTagSubmitting(true)
      try {
        const exists = session.tags.includes(tag)
        const nextTags = exists
          ? session.tags.filter((t) => t !== tag)
          : [...session.tags, tag]
        await onUpdateSession(session.id, { tags: nextTags })
      } catch (err) {
        onShowNotice(
          'error',
          `更新标签失败：${err instanceof Error ? err.message : String(err)}`
        )
      } finally {
        setTagSubmitting(false)
      }
    }

    const visibleTags = stripInternalSessionTags(session.tags)

    return (
      <div className="chat-header-group" ref={headerPopoverRootRef}>
        <div className="chat-header">
          <div className="chat-header-left">
            {editingTitle ? (
              <input
                className="chat-title-input"
                value={titleDraft}
                autoFocus
                onChange={(e) => setTitleDraft(e.target.value)}
                onCompositionStart={() => {
                  titleComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  titleComposingRef.current = false
                }}
                onBlur={() => void commitTitleRename()}
                onKeyDown={(e) => {
                  if (titleComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void commitTitleRename()
                  }
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setEditingTitle(false)
                  }
                }}
              />
            ) : (
              <strong
                className="chat-title-text ellipsis"
                title={`${session.title}（双击重命名）`}
                onDoubleClick={() => {
                  setTitleDraft(session.title)
                  setEditingTitle(true)
                }}
              >
                {session.title}
              </strong>
            )}

            {worktreeBadge && (
              <span
                className={`chat-worktree-capsule${worktreeBadge.missing ? ' is-missing' : ''}`}
                data-testid="chat-worktree-capsule"
              >
                <button
                  type="button"
                  className="chat-worktree-capsule-main"
                  title={`${worktreeBadge.tooltip}${onOpenWorktreeManager ? '\n点击打开 Worktree 管理' : onCopyWorktreePath ? '\n点击复制路径' : ''}`}
                  aria-label={`Worktree 分支 ${worktreeBadge.label}`}
                  onClick={() => {
                    if (onOpenWorktreeManager) {
                      onOpenWorktreeManager()
                    } else {
                      onCopyWorktreePath?.()
                    }
                  }}
                >
                  <span className="chat-worktree-capsule-glyph" aria-hidden="true">
                    ⎇
                  </span>
                  <span className="ellipsis chat-worktree-capsule-label">
                    {worktreeBadge.label}
                  </span>
                  {worktreeBadge.missing && (
                    <AlertTriangle size={11} className="chat-worktree-capsule-warn" aria-hidden="true" />
                  )}
                </button>
                {worktreePath && onCopyWorktreePath && (
                  <button
                    type="button"
                    className="chat-worktree-capsule-copy"
                    title={`复制 Worktree 路径：${worktreePath}`}
                    aria-label="复制 Worktree 路径"
                    onClick={onCopyWorktreePath}
                  >
                    <Copy size={10} />
                  </button>
                )}
              </span>
            )}

            {visibleTags.length > 0 && (
              <button
                type="button"
                className="chat-header-tags"
                title="点击管理会话标签"
                aria-label="管理会话标签"
                onClick={onToggleTags}
              >
                {visibleTags.slice(0, 2).map((tag) => (
                  <span
                    key={tag}
                    className="badge chat-header-tag-pill"
                    title={formatSessionTagTooltip(tag)}
                  >
                    #{tag}
                  </span>
                ))}
                {visibleTags.length > 2 && (
                  <span className="badge chat-header-tag-pill">
                    +{visibleTags.length - 2}
                  </span>
                )}
              </button>
            )}
          </div>

          <div className="chat-header-right">
            {(activityTotalCount > 0 || activityHasLiveWork || subagentPanelOpen) && (
              <button
                ref={activityToggleBtnRef}
                type="button"
                className={`icon-btn chat-activity-pill-btn${subagentPanelOpen ? ' is-active' : ''}${
                  activityHasLiveWork ? ' is-running' : ''
                }`}
                title={
                  subagentPanelOpen
                    ? '收起子 Agent 与后台任务列表'
                    : activityActiveCount > 0
                      ? `查看子 Agent 与后台任务（${activityActiveCount} 个运行中 / 共 ${activityTotalCount} 项）`
                      : `查看子 Agent 与后台任务（共 ${activityTotalCount} 项）`
                }
                aria-label="切换子 Agent 与后台任务列表"
                aria-expanded={subagentPanelOpen}
                onClick={onToggleSubagentPanel}
              >
                <Activity size={13} />
                <span
                  className={`chat-side-toggle-badge${activityHasLiveWork ? ' is-running' : ''}`}
                >
                  {activityActiveCount > 0
                    ? activityActiveCount
                    : activityHasLiveWork
                      ? '…'
                      : activityTotalCount}
                </span>
              </button>
            )}

            <button
              type="button"
              className={`icon-btn chat-side-toggle-btn${sideChatOpen ? ' is-active' : ''}${
                sideChatIsSending ? ' is-running' : ''
              }`}
              title={
                sideChatOpen
                  ? '收起侧边聊天面板'
                  : sideChatMsgCount > 0
                    ? `打开侧边聊天（已有 ${sideChatMsgCount} 条支线消息）`
                    : '打开侧边聊天（独立支线追问，不污染主会话）'
              }
              aria-label="切换侧边聊天面板"
              aria-expanded={sideChatOpen}
              onClick={onToggleSideChat}
            >
              <MessagesSquare size={14} />
              {(sideChatMsgCount > 0 || sideChatIsSending) && (
                <span className={`chat-side-toggle-badge${sideChatIsSending ? ' is-running' : ''}`}>
                  {sideChatIsSending ? '…' : sideChatMsgCount}
                </span>
              )}
            </button>

            {hasAnyProcessDetails && (
              <button
                type="button"
                className={`icon-btn chat-process-fold-btn${globalProcessCollapsed ? ' is-active' : ''}`}
                title={
                  globalProcessCollapsed
                    ? '已收起已完成轮次的过程细节（点击恢复默认展开状态）'
                    : '一键折叠已完成轮次的工具调用、思考与步骤细节（仍支持 Ctrl+F 搜索）'
                }
                aria-label="折叠过程细节"
                aria-pressed={globalProcessCollapsed}
                onClick={onToggleGlobalProcessFold}
              >
                {globalProcessCollapsed ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
              </button>
            )}

            {(messageCount > 0 || searchOpen) && (
              <button
                type="button"
                className={`icon-btn ${searchOpen ? 'is-active' : ''}`}
                title="搜索当前会话消息 (Ctrl+F)"
                aria-label="搜索当前会话消息"
                aria-expanded={searchOpen}
                onClick={onToggleSearch}
              >
                <Search size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Lightweight In-Session Search Bar (Ctrl+F) */}
        {searchBar}

        {/* On-demand Tags Bar */}
        {tagsOpen && (
          <div className="chat-sub-popover">
            <span style={{ color: 'var(--text-2)' }}>会话标签：</span>
            {visibleTags.map((tag) => (
              <span key={tag} className="badge" title={formatSessionTagTooltip(tag)}>
                #{tag}
                <button
                  type="button"
                  className="ghost"
                  style={{ padding: '0 2px', fontSize: 10 }}
                  onClick={() => void handleRemoveTag(tag)}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
            {RECOMMENDED_SESSION_TAGS.filter((p) => !session.tags.includes(p.id)).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="tag-pill"
                disabled={tagSubmitting}
                title={formatSessionTagTooltip(preset.id)}
                onClick={() => void handleTogglePresetTag(preset.id)}
              >
                +{preset.id}
              </button>
            ))}
            <input
              placeholder="自定义标签回车添加..."
              value={tagDraft}
              disabled={tagSubmitting}
              autoFocus
              onChange={(e) => setTagDraft(e.target.value)}
              onCompositionStart={() => {
                tagComposingRef.current = true
              }}
              onCompositionEnd={() => {
                tagComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (tagComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                  return
                }
                if (e.key === 'Enter' && tagDraft.trim()) {
                  e.preventDefault()
                  void handleAddTag()
                }
              }}
              style={{ width: 140, height: 26, padding: '2px 8px', fontSize: 11.5 }}
            />
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              style={{ marginLeft: 'auto' }}
              aria-label="关闭标签栏"
              onClick={onCloseTags}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* On-demand Markdown Export Options Popover */}
        {exportOpen && (
          <div className="chat-sub-popover">
            <span style={{ color: 'var(--text-2)', fontWeight: 600 }}>导出 GFM Markdown：</span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeUsageHeader}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeUsageHeader: e.target.checked }))
                }
              />
              Token 头
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeToolCalls}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeToolCalls: e.target.checked }))
                }
              />
              工具块
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <input
                type="checkbox"
                checked={exportOpts.includeThinking}
                onChange={(e) =>
                  setExportOpts((o) => ({ ...o, includeThinking: e.target.checked }))
                }
              />
              思考过程
            </label>
            {isStreamingOrSending && (
              <span className="chat-export-stream-hint" role="status">
                <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                <span>流式输出中，本次仅含已落盘消息</span>
              </span>
            )}
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                disabled={messageCount === 0}
                onClick={() => void onExport(false, exportOpts)}
              >
                <Copy size={12} />
                复制
              </button>
              <button
                type="button"
                className="primary"
                disabled={messageCount === 0 || !canSaveExportToHostDisk}
                title={
                  messageCount === 0
                    ? '暂无可导出的已落盘消息'
                    : canSaveExportToHostDisk
                      ? '保存到本地磁盘'
                      : saveExportToHostDiskReason ?? undefined
                }
                onClick={() => void onExport(true, exportOpts)}
              >
                <Download size={12} />
                保存 .md
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭导出选项"
                onClick={onCloseExport}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }
)
ChatHeaderBar.displayName = 'ChatHeaderBar'
