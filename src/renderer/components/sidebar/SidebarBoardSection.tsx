import React from 'react'
import { ChevronDown, ChevronRight, Clock, Loader2, Pin } from 'lucide-react'
import type { Session } from '@shared/types'
import type { SidebarNavRowHandlers } from './InlineRenameInput'
import type { SidebarInlineEditController, SidebarTreeController } from './ProjectNode'
import { BoardSessionRow, EMPTY_SIDEBAR_TAGS, SnoozedSessionRow } from './SessionRow'

export interface SidebarSnoozedSectionProps {
  tree: SidebarTreeController
  activeSessionId: string | null
  onSelectSession: (sessionId: string) => void
  onSessionContextMenu: (session: Session, source: 'tree' | 'board', x: number, y: number) => void
  onNavRowKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, handlers: SidebarNavRowHandlers) => void
  onWakeSession: (session: Session) => void
}

export const SidebarSnoozedSection: React.FC<SidebarSnoozedSectionProps> = ({
  tree,
  activeSessionId,
  onSelectSession,
  onSessionContextMenu,
  onNavRowKeyDown,
  onWakeSession
}) => {
  const {
    visibleSnoozedSessions,
    snoozedCollapsed,
    filterVisibility,
    projectById,
    snoozeNow,
    toggleSnoozedCollapsed
  } = tree
  const filterActive = filterVisibility.filterActive
  if (visibleSnoozedSessions.length === 0) return null
  return (
    <div
      className={`sidebar-snoozed-section ${snoozedCollapsed && !filterActive ? 'is-collapsed' : ''}`}
      data-testid="sidebar-snoozed-section"
    >
      <button
        type="button"
        className="sidebar-snoozed-header"
        aria-expanded={!snoozedCollapsed || filterActive}
        onClick={toggleSnoozedCollapsed}
      >
        <span className="sidebar-snoozed-title">
          {snoozedCollapsed && !filterActive ? (
            <ChevronRight size={12} />
          ) : (
            <ChevronDown size={12} />
          )}
          <Clock size={11} />
          <span className="ellipsis">已暂缓</span>
        </span>
        <span className="badge sidebar-count-badge">{visibleSnoozedSessions.length}</span>
      </button>
      {(!snoozedCollapsed || filterActive) && (
        <div className="sidebar-snoozed-list">
          {visibleSnoozedSessions.map((s) => {
            const proj = projectById.get(s.projectId)
            return (
              <SnoozedSessionRow
                key={s.id}
                session={s}
                projectName={proj?.name ?? '项目'}
                projectRootPath={proj?.rootPath}
                isActive={s.id === activeSessionId}
                snoozeNow={snoozeNow}
                onSelectSession={onSelectSession}
                onSessionContextMenu={onSessionContextMenu}
                onNavRowKeyDown={onNavRowKeyDown}
                onWakeSession={onWakeSession}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}

export interface SidebarBoardSectionProps {
  tree: SidebarTreeController
  inline: SidebarInlineEditController
  projectsCount: number
  sessionsCount: number
  activeSessionId: string | null
  selectedSessionIdSet: Set<string>
  batchMode: boolean
  canDeleteResources: boolean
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

export const SidebarBoardSection: React.FC<SidebarBoardSectionProps> = ({
  tree,
  inline,
  projectsCount,
  sessionsCount,
  activeSessionId,
  selectedSessionIdSet,
  batchMode,
  canDeleteResources,
  onSessionContextMenu,
  onNavRowKeyDown,
  onSessionInteraction,
  onActivateSession,
  onShiftArrowSession,
  onStartRenameSession,
  onUnpinSession,
  onDeleteKeySession
}) => {
  const {
    crossProjectBoard,
    boardCounts,
    boardCollapsed,
    projectById,
    allTags,
    toggleBoardCollapsed
  } = tree
  const {
    inlineEdit,
    inlineEditValue,
    inlineEditInputRef,
    skipNextBlurCommitRef,
    setInlineEditValue,
    commitInlineEdit,
    cancelInlineEdit
  } = inline
  if (crossProjectBoard.length === 0 && !(projectsCount > 0 && sessionsCount > 0)) {
    return null
  }
  const isBoardEmpty = crossProjectBoard.length === 0
  const isBoardCompact = boardCollapsed || isBoardEmpty

  return (
    <div
      className={`sidebar-board ${isBoardCompact ? 'is-collapsed' : ''} ${
        isBoardEmpty ? 'is-empty' : ''
      }`}
    >
      <button
        type="button"
        className="sidebar-board-header"
        aria-expanded={!isBoardCompact}
        disabled={isBoardEmpty}
        title={
          isBoardEmpty
            ? '暂无运行中 / 待审批 / Pin 会话'
            : boardCollapsed
              ? '展开活跃 / PIN 看板'
              : '折叠活跃 / PIN 看板'
        }
        onClick={toggleBoardCollapsed}
      >
        <span className="sidebar-board-title">
          {isBoardCompact ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
          <Pin size={11} />
          <span className="ellipsis">活跃 / PIN 看板</span>
        </span>
        <span className="sidebar-board-badges">
          {boardCounts.waitingApproval > 0 && (
            <span className="sidebar-alert-pill is-warn" title="等待审批的会话数">
              {boardCounts.waitingApproval} 审批
            </span>
          )}
          {boardCounts.error > 0 && (
            <span className="sidebar-alert-pill is-danger" title="运行报错的会话数">
              {boardCounts.error} 报错
            </span>
          )}
          {boardCollapsed && boardCounts.running > 0 && (
            <span className="sidebar-alert-pill is-running" title="运行中的会话数">
              <Loader2 size={10} strokeWidth={2.5} className="spin" aria-hidden="true" />
              {boardCounts.running} 运行
            </span>
          )}
          {boardCollapsed && boardCounts.unread > 0 && (
            <span className="sidebar-alert-pill is-unread" title="已完成未读的会话数">
              <span className="sidebar-alert-pill-dot" aria-hidden="true" />
              {boardCounts.unread} 未读
            </span>
          )}
          <span className="badge sidebar-count-badge">{crossProjectBoard.length}</span>
        </span>
      </button>

      {!isBoardCompact &&
        crossProjectBoard.map((s) => {
          const proj = projectById.get(s.projectId)
          const isRenamingBoard =
            inlineEdit?.kind === 'session' &&
            inlineEdit.id === s.id &&
            inlineEdit.source === 'board'
          const isEditingBoardTags =
            inlineEdit?.kind === 'session-tags' &&
            inlineEdit.id === s.id &&
            inlineEdit.source === 'board'
          return (
            <BoardSessionRow
              key={s.id}
              session={s}
              projectName={proj?.name ?? '项目'}
              projectRootPath={proj?.rootPath}
              isActive={s.id === activeSessionId}
              isChecked={selectedSessionIdSet.has(s.id)}
              batchMode={batchMode}
              canDeleteResources={canDeleteResources}
              isRenaming={isRenamingBoard}
              isEditingTags={isEditingBoardTags}
              inlineEditValue={isRenamingBoard || isEditingBoardTags ? inlineEditValue : ''}
              allTags={isEditingBoardTags ? allTags : EMPTY_SIDEBAR_TAGS}
              inlineEditInputRef={inlineEditInputRef}
              skipNextBlurCommitRef={skipNextBlurCommitRef}
              onInlineEditValueChange={setInlineEditValue}
              onCommitInlineEdit={commitInlineEdit}
              onCancelInlineEdit={cancelInlineEdit}
              onSessionContextMenu={onSessionContextMenu}
              onNavRowKeyDown={onNavRowKeyDown}
              onSessionInteraction={onSessionInteraction}
              onActivateSession={onActivateSession}
              onShiftArrowSession={onShiftArrowSession}
              onStartRenameSession={onStartRenameSession}
              onUnpinSession={onUnpinSession}
              onDeleteKeySession={onDeleteKeySession}
            />
          )
        })}
    </div>
  )
}
