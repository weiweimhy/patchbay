import React from 'react'
import { Bell, CornerDownRight, HelpCircle, Loader2, Pin, PinOff, Trash2 } from 'lucide-react'
import { formatSessionTagTooltip, mergeSessionTagSuggestions } from '@shared/sessionTags'
import type { Session } from '@shared/types'
import {
  formatSidebarSessionTooltip,
  formatSnoozeRemaining,
  parseSessionTagsInput,
  resolveSessionRowStatusMeta,
  resolveSessionStatusVisual
} from '../../utils/leftSidebarHelpers'
import { InlineRenameInput, type SidebarNavRowHandlers } from './InlineRenameInput'

export const EMPTY_SIDEBAR_TAGS: string[] = []

export const StatusIndicator: React.FC<{ dotClass: Session['status']; label: string }> = React.memo(
  ({ dotClass, label }) => (
    <span className={`status-indicator is-${dotClass}`} title={label} aria-label={label}>
      {dotClass === 'running' ? (
        <Loader2
          size={13}
          strokeWidth={2.4}
          className="spin status-running-spinner"
          aria-hidden="true"
        />
      ) : dotClass === 'waiting-input' ? (
        <HelpCircle
          size={13}
          strokeWidth={2.3}
          className="status-waiting-input-icon"
          aria-hidden="true"
        />
      ) : (
        <span className={`status-dot ${dotClass}`} aria-hidden="true" />
      )}
    </span>
  )
)

export interface InlineTagEditorProps {
  session: Session
  value: string
  allTags: string[]
  inputRef: React.RefObject<HTMLInputElement | null>
  onChange: (value: string) => void
  onCommit: () => Promise<void>
  onCancel: () => void
}

export const InlineTagEditor: React.FC<InlineTagEditorProps> = ({
  session,
  value,
  allTags,
  inputRef,
  onChange,
  onCommit,
  onCancel
}) => {
  const parsedTags = parseSessionTagsInput(value)
  const tagSuggestions = mergeSessionTagSuggestions(allTags, 6)
  return (
    <div
      className="sidebar-inline-tag-editor"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <div className="sidebar-inline-tag-row">
        <input
          ref={inputRef}
          aria-label={`编辑会话 ${session.title} 的标签`}
          placeholder="点选推荐标签或输入自定义标签…"
          value={value}
          autoFocus
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              void onCommit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onCancel()
            }
          }}
        />
        <button type="button" className="primary" onClick={() => void onCommit()}>
          保存
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          取消
        </button>
      </div>
      <div className="sidebar-inline-tag-suggestions" aria-label="推荐与已有标签">
        {tagSuggestions.map(({ tag }) => {
          const active = parsedTags.includes(tag)
          return (
            <button
              key={tag}
              type="button"
              className={`tag-pill ${active ? 'active' : ''}`}
              title={formatSessionTagTooltip(tag)}
              onClick={() => {
                const next = active ? parsedTags.filter((t) => t !== tag) : [...parsedTags, tag]
                onChange(next.join(', '))
              }}
            >
              #{tag}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export interface SessionRowProps {
  session: Session
  worktreeBadgeLabel?: string | null
  worktreeBadgeMissing?: boolean
  worktreeBadgeTooltip?: string
  isActive: boolean
  isChecked: boolean
  isHighlighted: boolean
  batchMode: boolean
  canDeleteResources: boolean
  deleteResourcesReason: string | null
  isRenaming: boolean
  isEditingTags: boolean
  inlineEditValue: string
  allTags: string[]
  dropClass: string
  inlineEditInputRef: React.RefObject<HTMLInputElement | null>
  skipNextBlurCommitRef: React.MutableRefObject<boolean>
  onInlineEditValueChange: (value: string) => void
  onCommitInlineEdit: () => Promise<void>
  onCancelInlineEdit: () => void
  onSessionDragStart: (session: Session, e: React.DragEvent<HTMLElement>) => void
  onSessionDragEnd: () => void
  onSessionDragOver: (session: Session, e: React.DragEvent<HTMLElement>) => void
  onSessionDragLeave: (session: Session, e: React.DragEvent<HTMLElement>) => void
  onSessionDrop: (session: Session, e: React.DragEvent<HTMLElement>) => void
  onSessionContextMenu: (session: Session, source: 'tree' | 'board', x: number, y: number) => void
  onNavRowKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, handlers: SidebarNavRowHandlers) => void
  onSessionInteraction: (
    session: Session,
    source: 'tree' | 'board',
    options: { ctrlOrMeta: boolean; shift: boolean; fromCheckbox?: boolean }
  ) => void
  onActivateSession: (session: Session, source: 'tree' | 'board') => void
  onShiftArrowSession: (session: Session, source: 'tree' | 'board', delta: 1 | -1) => void
  onStartRenameSession: (session: Session, source: 'tree' | 'board') => void
  onTogglePinSession: (session: Session) => void
  onDeleteSession: (session: Session) => void
  onDeleteKeySession: (session: Session) => void
}

const SessionRowInner: React.FC<SessionRowProps> = ({
  session: s,
  worktreeBadgeLabel = null,
  worktreeBadgeMissing = false,
  worktreeBadgeTooltip,
  isActive,
  isChecked,
  isHighlighted,
  batchMode,
  canDeleteResources,
  deleteResourcesReason,
  isRenaming,
  isEditingTags,
  inlineEditValue,
  allTags,
  dropClass,
  inlineEditInputRef,
  skipNextBlurCommitRef,
  onInlineEditValueChange,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onSessionDragStart,
  onSessionDragEnd,
  onSessionDragOver,
  onSessionDragLeave,
  onSessionDrop,
  onSessionContextMenu,
  onNavRowKeyDown,
  onSessionInteraction,
  onActivateSession,
  onShiftArrowSession,
  onStartRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onDeleteKeySession
}) => {
  const statusVisual = resolveSessionStatusVisual(s)
  const statusMeta = resolveSessionRowStatusMeta(s)
  const canDrag = !batchMode && !isRenaming && s.archivedAt === null
  const parentNavKey = s.groupId ? `sg:${s.groupId}` : `proj:${s.projectId}`

  return (
    <React.Fragment>
      <div
        className={`tree-row sidebar-session-row ${isActive ? 'active' : ''} ${
          isChecked ? 'is-batch-selected' : ''
        } ${statusMeta.rowClass} ${s.archivedAt ? 'is-archived' : ''} ${
          isHighlighted ? 'is-reveal-flash' : ''
        } ${dropClass}`}
        aria-selected={batchMode ? isChecked : undefined}
        tabIndex={isRenaming ? -1 : 0}
        data-sidebar-nav-row={isRenaming ? undefined : '1'}
        data-nav-key={`sess:tree:${s.id}`}
        draggable={canDrag}
        onDragStart={(e) => {
          if (!canDrag) return
          onSessionDragStart(s, e)
        }}
        onDragEnd={onSessionDragEnd}
        onDragOver={(e) => onSessionDragOver(s, e)}
        onDragLeave={(e) => onSessionDragLeave(s, e)}
        onDrop={(e) => onSessionDrop(s, e)}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onSessionContextMenu(s, 'tree', e.clientX, e.clientY)
        }}
        onKeyDown={(e) =>
          onNavRowKeyDown(e, {
            onActivate: () => onActivateSession(s, 'tree'),
            onToggleSelect: () =>
              onSessionInteraction(s, 'tree', { ctrlOrMeta: true, shift: false }),
            onShiftMove: (delta) => onShiftArrowSession(s, 'tree', delta),
            onRename: () => onStartRenameSession(s, 'tree'),
            onContextMenuAt: (x, y) => onSessionContextMenu(s, 'tree', x, y),
            parentNavKey,
            onDelete: canDeleteResources ? () => onDeleteKeySession(s) : undefined
          })
        }
        onClick={(e) => {
          if (isRenaming) return
          onSessionInteraction(s, 'tree', {
            ctrlOrMeta: e.ctrlKey || e.metaKey,
            shift: e.shiftKey
          })
        }}
      >
        {batchMode && (
          <input
            type="checkbox"
            className="sidebar-session-checkbox"
            tabIndex={-1}
            checked={isChecked}
            onChange={() => {}}
            onClick={(e) => {
              e.stopPropagation()
              onSessionInteraction(s, 'tree', {
                ctrlOrMeta: e.ctrlKey || e.metaKey,
                shift: e.shiftKey,
                fromCheckbox: true
              })
            }}
          />
        )}
        <StatusIndicator dotClass={statusVisual.dotClass} label={statusVisual.label} />
        {s.parentSessionId && (
          <span
            className="sidebar-handoff-indicator"
            title="由其他引擎会话切引擎续接而来"
          >
            <CornerDownRight size={11} />
          </span>
        )}
        {isRenaming ? (
          <InlineRenameInput
            ariaLabel="重命名会话"
            value={inlineEditValue}
            inputRef={inlineEditInputRef}
            skipNextBlurCommitRef={skipNextBlurCommitRef}
            onChange={onInlineEditValueChange}
            onCommit={onCommitInlineEdit}
            onCancel={onCancelInlineEdit}
          />
        ) : (
          <span
            className="ellipsis sidebar-session-title"
            title={formatSidebarSessionTooltip(s)}
          >
            {s.title}
          </span>
        )}
        {!isRenaming && worktreeBadgeLabel && (
          <span
            className={`sidebar-session-wt-badge${worktreeBadgeMissing ? ' is-missing' : ''}`}
            title={worktreeBadgeTooltip}
            aria-label={
              worktreeBadgeMissing
                ? `Worktree 目录缺失：${worktreeBadgeLabel}`
                : `Worktree 分支：${worktreeBadgeLabel}`
            }
          >
            <span aria-hidden="true">⎇</span>
            <span className="sidebar-session-wt-branch">{worktreeBadgeLabel}</span>
          </span>
        )}
        {!isRenaming && statusMeta.badgeText && (
          <span
            className={`sidebar-status-tag ${statusMeta.badgeClass}`}
            title={statusMeta.label}
          >
            {statusMeta.badgeText}
          </span>
        )}
        {!isRenaming && !statusMeta.badgeText && (
          <span
            className={`pill-engine ${s.engine}`}
            title={
              s.engine === 'agy'
                ? 'Antigravity (AGY)'
                : s.engine === 'codex'
                  ? 'Codex (CDX)'
                  : 'WorkBuddy (WB)'
            }
          >
            {s.engine === 'agy' ? 'AGY' : s.engine === 'codex' ? 'CDX' : 'WB'}
          </span>
        )}
        {!isRenaming && s.pinned && (
          <span className="row-pin-indicator" title="已固定到看板">
            <Pin size={11} fill="currentColor" />
          </span>
        )}
        {!isRenaming && (
          <div className="row-actions">
            <button
              type="button"
              tabIndex={-1}
              className={`icon-btn icon-btn-sm ${s.pinned ? 'is-pinned-action' : ''}`}
              title={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板（免 TTL 自动清理）'}
              aria-label={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板'}
              onClick={(e) => {
                e.stopPropagation()
                onTogglePinSession(s)
              }}
            >
              <Pin size={12} fill={s.pinned ? 'currentColor' : 'none'} />
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="icon-btn icon-btn-sm"
              title={
                canDeleteResources
                  ? '删除会话'
                  : deleteResourcesReason ?? '远端策略禁止删除'
              }
              aria-label="删除会话"
              disabled={!canDeleteResources}
              onClick={(e) => {
                e.stopPropagation()
                onDeleteSession(s)
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        )}
      </div>
      {isEditingTags && (
        <InlineTagEditor
          session={s}
          value={inlineEditValue}
          allTags={allTags}
          inputRef={inlineEditInputRef}
          onChange={onInlineEditValueChange}
          onCommit={onCommitInlineEdit}
          onCancel={onCancelInlineEdit}
        />
      )}
    </React.Fragment>
  )
}

export const SessionRow = React.memo(SessionRowInner)

export interface BoardSessionRowProps {
  session: Session
  projectName: string
  projectRootPath?: string
  isActive: boolean
  isChecked: boolean
  batchMode: boolean
  canDeleteResources: boolean
  isRenaming: boolean
  isEditingTags: boolean
  inlineEditValue: string
  allTags: string[]
  inlineEditInputRef: React.RefObject<HTMLInputElement | null>
  skipNextBlurCommitRef: React.MutableRefObject<boolean>
  onInlineEditValueChange: (value: string) => void
  onCommitInlineEdit: () => Promise<void>
  onCancelInlineEdit: () => void
  onSessionContextMenu: (session: Session, source: 'tree' | 'board', x: number, y: number) => void
  onNavRowKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, handlers: SidebarNavRowHandlers) => void
  onSessionInteraction: (
    session: Session,
    source: 'tree' | 'board',
    options: { ctrlOrMeta: boolean; shift: boolean; fromCheckbox?: boolean }
  ) => void
  onActivateSession: (session: Session, source: 'tree' | 'board') => void
  onShiftArrowSession: (session: Session, source: 'tree' | 'board', delta: 1 | -1) => void
  onStartRenameSession: (session: Session, source: 'tree' | 'board') => void
  onUnpinSession: (session: Session) => void
  onDeleteKeySession: (session: Session) => void
}

const BoardSessionRowInner: React.FC<BoardSessionRowProps> = ({
  session: s,
  projectName,
  projectRootPath,
  isActive,
  isChecked,
  batchMode,
  canDeleteResources,
  isRenaming,
  isEditingTags,
  inlineEditValue,
  allTags,
  inlineEditInputRef,
  skipNextBlurCommitRef,
  onInlineEditValueChange,
  onCommitInlineEdit,
  onCancelInlineEdit,
  onSessionContextMenu,
  onNavRowKeyDown,
  onSessionInteraction,
  onActivateSession,
  onShiftArrowSession,
  onStartRenameSession,
  onUnpinSession,
  onDeleteKeySession
}) => {
  const statusVisual = resolveSessionStatusVisual(s)
  const statusMeta = resolveSessionRowStatusMeta(s)

  return (
    <React.Fragment>
      <div
        className={`board-item ${isActive ? 'active' : ''} ${
          isChecked ? 'is-batch-selected' : ''
        } ${statusMeta.rowClass}`}
        aria-selected={batchMode ? isChecked : undefined}
        tabIndex={isRenaming ? -1 : 0}
        data-sidebar-nav-row={isRenaming ? undefined : '1'}
        data-nav-key={`sess:board:${s.id}`}
        onClick={(e) => {
          if (isRenaming) return
          onSessionInteraction(s, 'board', {
            ctrlOrMeta: e.ctrlKey || e.metaKey,
            shift: e.shiftKey
          })
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          onSessionContextMenu(s, 'board', e.clientX, e.clientY)
        }}
        onKeyDown={(e) =>
          onNavRowKeyDown(e, {
            onActivate: () => onActivateSession(s, 'board'),
            onToggleSelect: () =>
              onSessionInteraction(s, 'board', {
                ctrlOrMeta: true,
                shift: false
              }),
            onShiftMove: (delta) => onShiftArrowSession(s, 'board', delta),
            onRename: () => onStartRenameSession(s, 'board'),
            onContextMenuAt: (x, y) => onSessionContextMenu(s, 'board', x, y),
            onDelete: canDeleteResources ? () => onDeleteKeySession(s) : undefined
          })
        }
      >
        {batchMode && (
          <input
            type="checkbox"
            className="sidebar-session-checkbox"
            tabIndex={-1}
            checked={isChecked}
            onChange={() => {}}
            onClick={(e) => {
              e.stopPropagation()
              onSessionInteraction(s, 'board', {
                ctrlOrMeta: e.ctrlKey || e.metaKey,
                shift: e.shiftKey,
                fromCheckbox: true
              })
            }}
          />
        )}
        <StatusIndicator dotClass={statusVisual.dotClass} label={statusVisual.label} />
        <span className="board-proj-pill" title={projectRootPath}>
          {projectName}
        </span>
        {isRenaming ? (
          <InlineRenameInput
            ariaLabel="重命名看板会话"
            value={inlineEditValue}
            inputRef={inlineEditInputRef}
            skipNextBlurCommitRef={skipNextBlurCommitRef}
            onChange={onInlineEditValueChange}
            onCommit={onCommitInlineEdit}
            onCancel={onCancelInlineEdit}
          />
        ) : (
          <span
            className="ellipsis board-session-title"
            title={formatSidebarSessionTooltip(
              s,
              s.engine === 'agy' ? 'AGY' : s.engine === 'codex' ? 'CDX' : 'WB'
            )}
          >
            {s.title}
          </span>
        )}
        {!isRenaming && statusMeta.badgeText && (
          <span
            className={`sidebar-status-tag ${statusMeta.badgeClass}`}
            title={statusMeta.label}
          >
            {statusMeta.badgeText}
          </span>
        )}
        {!isRenaming && s.pinned && (
          <span className="row-pin-indicator" title="已固定到看板">
            <Pin size={11} fill="currentColor" />
          </span>
        )}
        {!isRenaming && s.pinned && (
          <div className="row-actions">
            <button
              type="button"
              tabIndex={-1}
              className="icon-btn icon-btn-sm is-pinned-action"
              title="取消置顶（移出看板）"
              aria-label="取消置顶"
              onClick={(e) => {
                e.stopPropagation()
                onUnpinSession(s)
              }}
            >
              <PinOff size={12} />
            </button>
          </div>
        )}
      </div>
      {isEditingTags && (
        <InlineTagEditor
          session={s}
          value={inlineEditValue}
          allTags={allTags}
          inputRef={inlineEditInputRef}
          onChange={onInlineEditValueChange}
          onCommit={onCommitInlineEdit}
          onCancel={onCancelInlineEdit}
        />
      )}
    </React.Fragment>
  )
}

export const BoardSessionRow = React.memo(BoardSessionRowInner)

export interface SnoozedSessionRowProps {
  session: Session
  projectName: string
  projectRootPath?: string
  isActive: boolean
  snoozeNow: number
  onSelectSession: (sessionId: string) => void
  onSessionContextMenu: (session: Session, source: 'tree' | 'board', x: number, y: number) => void
  onNavRowKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, handlers: SidebarNavRowHandlers) => void
  onWakeSession: (session: Session) => void
}

const SnoozedSessionRowInner: React.FC<SnoozedSessionRowProps> = ({
  session: s,
  projectName,
  projectRootPath,
  isActive,
  snoozeNow,
  onSelectSession,
  onSessionContextMenu,
  onNavRowKeyDown,
  onWakeSession
}) => {
  const statusVisual = resolveSessionStatusVisual(s)
  const remainingLabel = s.snoozedUntil ? formatSnoozeRemaining(s.snoozedUntil, snoozeNow) : '暂缓中'

  return (
    <div
      className={`board-item sidebar-snoozed-item ${isActive ? 'active' : ''}`}
      tabIndex={0}
      data-sidebar-nav-row="1"
      data-nav-key={`sess:snoozed:${s.id}`}
      onClick={() => onSelectSession(s.id)}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onSessionContextMenu(s, 'tree', e.clientX, e.clientY)
      }}
      onKeyDown={(e) =>
        onNavRowKeyDown(e, {
          onActivate: () => onSelectSession(s.id),
          onContextMenuAt: (x, y) => onSessionContextMenu(s, 'tree', x, y)
        })
      }
    >
      <StatusIndicator dotClass={statusVisual.dotClass} label={statusVisual.label} />
      <span className="board-proj-pill" title={projectRootPath}>
        {projectName}
      </span>
      <span
        className="ellipsis board-session-title"
        title={`${s.title} · 暂缓至 ${remainingLabel}`}
      >
        {s.title}
      </span>
      <span
        className="sidebar-snoozed-remaining"
        title={`将于 ${remainingLabel}自动唤醒（新事件亦会立即唤醒）`}
      >
        {remainingLabel}
      </span>
      <div className="row-actions">
        <button
          type="button"
          tabIndex={-1}
          className="icon-btn icon-btn-sm"
          title="立即唤醒（取消暂缓）"
          aria-label="立即唤醒会话"
          onClick={(e) => {
            e.stopPropagation()
            onWakeSession(s)
          }}
        >
          <Bell size={12} />
        </button>
      </div>
    </div>
  )
}

export const SnoozedSessionRow = React.memo(SnoozedSessionRowInner)
