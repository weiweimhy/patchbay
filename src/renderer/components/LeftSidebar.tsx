import React, { useMemo, useState } from 'react'
import {
  Archive,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Layers,
  Pin,
  Plus,
  Search,
  Trash2,
  X
} from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type { Project, Session } from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'

const STATUS_LABEL: Record<Session['status'], string> = {
  idle: '空闲',
  running: '运行中',
  'waiting-approval': '等审批',
  'completed-unread': '已完成未读',
  error: '报错'
}

export const LeftSidebar: React.FC = () => {
  const {
    projectGroups,
    projects,
    sessionGroups,
    sessions,
    selectedProjectId,
    activeSessionId,
    searchQuery,
    activeTagFilter,
    showArchived,
    batchMode,
    selectedSessionIds,
    settings,
    selectProject,
    selectSession,
    setSearchQuery,
    setActiveTagFilter,
    setShowArchived,
    setBatchMode,
    toggleSessionSelection,
    createProjectGroup,
    updateProjectGroup,
    deleteProjectGroup,
    addProjectViaDialog,
    addProject,
    reorderProjects,
    createSessionGroup,
    updateSessionGroup,
    deleteSessionGroup,
    createSession,
    updateSession,
    reorderSessions,
    runBatchAction,
    deleteSession
  } = useWorkspaceStore()
  const caps = useRemoteCapabilities()

  const [newProjectGroupName, setNewProjectGroupName] = useState('')
  const [showGroupInput, setShowGroupInput] = useState(false)
  const [manualPathInput, setManualPathInput] = useState('')
  const [showManualPath, setShowManualPath] = useState(false)
  const [newSessionForProject, setNewSessionForProject] = useState<string | null>(null)
  const [newSessionEngine, setNewSessionEngine] = useState<EngineId>(
    settings?.defaultEngine ?? 'agy'
  )
  const [newSessionModel, setNewSessionModel] = useState('')
  const [newSessionMode, setNewSessionMode] = useState<UnifiedMode>(
    settings?.defaultMode ?? 'approve-edits'
  )
  const [newSessionGroupForProject, setNewSessionGroupForProject] = useState<string | null>(null)
  const [newSessionGroupName, setNewSessionGroupName] = useState('')
  const [batchTagInput, setBatchTagInput] = useState('')
  const [batchTargetGroupId, setBatchTargetGroupId] = useState<string>('')
  const [dragPayload, setDragPayload] = useState<{
    kind: 'project' | 'session'
    id: string
    projectId?: string
  } | null>(null)

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  )

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const s of sessions) {
      for (const t of s.tags) set.add(t)
    }
    return [...set].sort()
  }, [sessions])

  // Flat cross-project active / pinned board (Pain point #3: ALWAYS shows [Project Badge] + Engine + Status)
  const crossProjectBoard = useMemo(() => {
    return sessions
      .filter(
        (s) =>
          !s.archivedAt &&
          (s.pinned ||
            s.status === 'running' ||
            s.status === 'waiting-approval' ||
            s.status === 'error' ||
            s.unread)
      )
      .sort((a, b) => {
        const priority = (s: Session): number => {
          if (s.status === 'waiting-approval') return 0
          if (s.status === 'running') return 1
          if (s.status === 'error') return 2
          if (s.unread) return 3
          if (s.pinned) return 4
          return 5
        }
        return priority(a) - priority(b) || b.lastActiveAt - a.lastActiveAt
      })
  }, [sessions])

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return sessions.filter((s) => {
      if (!showArchived && s.archivedAt) return false
      if (activeTagFilter && !s.tags.includes(activeTagFilter)) return false
      if (q) {
        const proj = projectById.get(s.projectId)
        const hay = `${s.title} ${s.tags.join(' ')} ${proj?.name ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [sessions, showArchived, activeTagFilter, searchQuery, projectById])

  const handleDropProject = async (targetGroupId: string | null, beforeProjectId?: string) => {
    if (!dragPayload || dragPayload.kind !== 'project') return
    const draggedId = dragPayload.id
    setDragPayload(null)
    if (draggedId === beforeProjectId) return

    // Rebuild fixed custom sort_order inside target group (never mutates on activity!)
    const groupSiblings = projects
      .filter((p) => p.groupId === targetGroupId && p.id !== draggedId)
      .sort((a, b) => a.sortOrder - b.sortOrder)

    const insertIdx = beforeProjectId
      ? Math.max(0, groupSiblings.findIndex((p) => p.id === beforeProjectId))
      : groupSiblings.length
    const dragged = projectById.get(draggedId)
    if (!dragged) return

    groupSiblings.splice(insertIdx, 0, { ...dragged, groupId: targetGroupId })
    await reorderProjects(
      groupSiblings.map((p, idx) => ({
        id: p.id,
        groupId: targetGroupId,
        sortOrder: idx
      }))
    )
  }

  const handleDropSession = async (
    projectId: string,
    targetGroupId: string | null,
    beforeSessionId?: string
  ) => {
    if (!dragPayload || dragPayload.kind !== 'session' || dragPayload.projectId !== projectId) return
    const draggedId = dragPayload.id
    setDragPayload(null)
    if (draggedId === beforeSessionId) return

    const siblings = sessions
      .filter((s) => s.projectId === projectId && s.groupId === targetGroupId && s.id !== draggedId)
      .sort((a, b) => a.sortOrder - b.sortOrder)
    const dragged = sessions.find((s) => s.id === draggedId)
    if (!dragged) return

    const insertIdx = beforeSessionId
      ? Math.max(0, siblings.findIndex((s) => s.id === beforeSessionId))
      : siblings.length
    siblings.splice(insertIdx, 0, { ...dragged, groupId: targetGroupId })
    await reorderSessions(
      siblings.map((s, idx) => ({
        id: s.id,
        groupId: targetGroupId,
        sortOrder: idx
      }))
    )
  }

  const renderSessionRow = (s: Session) => {
    const isActive = s.id === activeSessionId
    const isChecked = selectedSessionIds.includes(s.id)
    return (
      <div
        key={s.id}
        className={`tree-row sidebar-session-row ${isActive ? 'active' : ''}`}
        draggable={!batchMode}
        onDragStart={(e) => {
          e.stopPropagation()
          setDragPayload({ kind: 'session', id: s.id, projectId: s.projectId })
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.stopPropagation()
          void handleDropSession(s.projectId, s.groupId, s.id)
        }}
        onClick={() => {
          if (batchMode) {
            toggleSessionSelection(s.id)
          } else {
            void selectSession(s.id)
          }
        }}
      >
        {batchMode && (
          <input
            type="checkbox"
            checked={isChecked}
            onChange={() => toggleSessionSelection(s.id)}
            onClick={(e) => e.stopPropagation()}
          />
        )}
        <span className={`status-dot ${s.status}`} title={STATUS_LABEL[s.status]} />
        <span className={`pill-engine ${s.engine}`}>{s.engine === 'agy' ? 'AGY' : 'CDX'}</span>
        {s.parentSessionId && (
          <span
            style={{ color: 'var(--text-2)', display: 'inline-flex', flexShrink: 0 }}
            title="由其他引擎会话切引擎续接而来"
          >
            <CornerDownRight size={11} />
          </span>
        )}
        <span className="ellipsis" title={s.title}>
          {s.title}
        </span>
        {s.tags.slice(0, 1).map((t) => (
          <span key={t} className="badge" style={{ fontSize: 10, padding: '1px 5px' }}>
            #{t}
          </span>
        ))}
        {s.pinned && (
          <span className="row-pin-indicator" title="已固定到看板">
            <Pin size={11} fill="currentColor" />
          </span>
        )}
        <div className="row-actions">
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            style={s.pinned ? { color: '#fcd34d' } : undefined}
            title={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板（免 TTL 自动清理）'}
            onClick={(e) => {
              e.stopPropagation()
              void updateSession(s.id, { pinned: !s.pinned })
            }}
          >
            <Pin size={12} fill={s.pinned ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title={caps.canDeleteResources ? '删除会话' : caps.deleteResourcesReason ?? '远端策略禁止删除'}
            disabled={!caps.canDeleteResources}
            onClick={(e) => {
              e.stopPropagation()
              if (!caps.canDeleteResources) return
              if (window.confirm(`确认删除会话「${s.title}」？（Token 账本会永久保留）`)) {
                void deleteSession(s.id)
              }
            }}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
    )
  }

  const renderProjectNode = (project: Project) => {
    const isSelected = project.id === selectedProjectId
    const projSessionGroups = sessionGroups
      .filter((g) => g.projectId === project.id)
      .sort((a, b) => a.sortOrder - b.sortOrder)
    const projSessions = filteredSessions
      .filter((s) => s.projectId === project.id)
      .sort((a, b) => a.sortOrder - b.sortOrder)
    const ungroupedSessions = projSessions.filter((s) => !s.groupId)

    return (
      <div
        key={project.id}
        style={{ marginBottom: 4 }}
        draggable
        onDragStart={(e) => {
          e.stopPropagation()
          setDragPayload({ kind: 'project', id: project.id })
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.stopPropagation()
          if (dragPayload?.kind === 'project') {
            void handleDropProject(project.groupId, project.id)
          } else if (dragPayload?.kind === 'session' && dragPayload.projectId === project.id) {
            void handleDropSession(project.id, null)
          }
        }}
      >
        <div
          className={`tree-row sidebar-project-row ${isSelected ? 'active' : ''}`}
          onClick={() => selectProject(project.id)}
        >
          {isSelected ? (
            <FolderOpen size={14} style={{ color: '#93c5fd', flexShrink: 0 }} />
          ) : (
            <Folder size={14} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
          )}
          <span className="ellipsis" title={project.rootPath}>
            {project.name}
          </span>
          {project.vcsType !== 'none' && (
            <span className={`pill-vcs ${project.vcsType}`}>{project.vcsType.toUpperCase()}</span>
          )}
          <div className="row-actions">
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="新建对话分组（单层）"
              onClick={(e) => {
                e.stopPropagation()
                setNewSessionGroupForProject(
                  newSessionGroupForProject === project.id ? null : project.id
                )
              }}
            >
              <FolderPlus size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="在此项目下新建会话"
              onClick={(e) => {
                e.stopPropagation()
                setNewSessionForProject(newSessionForProject === project.id ? null : project.id)
                setNewSessionEngine(project.defaultEngine)
                if (!caps.canUseAutoMode && newSessionMode === 'auto') {
                  setNewSessionMode('approve-edits')
                }
              }}
            >
              <Plus size={14} />
            </button>
          </div>
        </div>

        {newSessionGroupForProject === project.id && (
          <div style={{ display: 'flex', gap: 5, padding: '4px 6px 6px 18px' }}>
            <input
              placeholder="对话分组名（单层）"
              value={newSessionGroupName}
              autoFocus
              onChange={(e) => setNewSessionGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newSessionGroupName.trim()) {
                  void createSessionGroup(project.id, newSessionGroupName.trim())
                  setNewSessionGroupName('')
                  setNewSessionGroupForProject(null)
                } else if (e.key === 'Escape') {
                  setNewSessionGroupForProject(null)
                }
              }}
              style={{ flex: 1, minWidth: 0, height: 28, fontSize: 12 }}
            />
            <button
              type="button"
              className="primary"
              onClick={async () => {
                if (!newSessionGroupName.trim()) return
                await createSessionGroup(project.id, newSessionGroupName.trim())
                setNewSessionGroupName('')
                setNewSessionGroupForProject(null)
              }}
            >
              建组
            </button>
          </div>
        )}

        {newSessionForProject === project.id && (
          <div className="sidebar-inline-card">
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                value={newSessionEngine}
                onChange={(e) => setNewSessionEngine(e.target.value as EngineId)}
                style={{ flex: 1, height: 28, fontSize: 12 }}
              >
                <option value="agy">Antigravity (agy)</option>
                <option value="codex">Codex (app-server)</option>
              </select>
              <select
                value={!caps.canUseAutoMode && newSessionMode === 'auto' ? 'approve-edits' : newSessionMode}
                onChange={(e) => setNewSessionMode(e.target.value as UnifiedMode)}
                style={{ flex: 1, height: 28, fontSize: 12 }}
              >
                <option value="read-only">只读模式</option>
                <option value="approve-edits">审批模式</option>
                <option value="auto" disabled={!caps.canUseAutoMode}>
                  {caps.canUseAutoMode ? '自动模式' : '自动（远端禁用）'}
                </option>
              </select>
            </div>
            <input
              placeholder="模型 ID（留空使用 CLI 默认）"
              value={newSessionModel}
              onChange={(e) => setNewSessionModel(e.target.value)}
              style={{ height: 28, fontSize: 12 }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button type="button" onClick={() => setNewSessionForProject(null)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={async () => {
                  await createSession({
                    projectId: project.id,
                    engine: newSessionEngine,
                    model: newSessionModel.trim() || null,
                    mode:
                      !caps.canUseAutoMode && newSessionMode === 'auto'
                        ? 'approve-edits'
                        : newSessionMode
                  })
                  setNewSessionModel('')
                  setNewSessionForProject(null)
                }}
              >
                创建会话
              </button>
            </div>
          </div>
        )}

        {/* Single-layer Session Groups inside this Project */}
        {projSessionGroups.map((sg) => {
          const groupSessions = projSessions.filter((s) => s.groupId === sg.id)
          return (
            <div
              key={sg.id}
              style={{ marginLeft: 10 }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.stopPropagation()
                void handleDropSession(project.id, sg.id)
              }}
            >
              <div
                className="tree-row sidebar-group-row"
                onClick={() => void updateSessionGroup(sg.id, { collapsed: !sg.collapsed })}
              >
                {sg.collapsed ? (
                  <ChevronRight size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronDown size={13} style={{ flexShrink: 0 }} />
                )}
                <span className="ellipsis" style={{ fontWeight: 550 }}>
                  {sg.name}
                </span>
                <span className="badge" style={{ fontSize: 10 }}>
                  {groupSessions.length}
                </span>
                <div className="row-actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    disabled={!caps.canDeleteResources}
                    title={
                      caps.canDeleteResources
                        ? '删除分组（组内会话退回未分组，不删数据）'
                        : caps.deleteResourcesReason ?? '远端策略禁止删除'
                    }
                    onClick={(e) => {
                      e.stopPropagation()
                      if (!caps.canDeleteResources) return
                      void deleteSessionGroup(sg.id)
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
              {!sg.collapsed && groupSessions.map(renderSessionRow)}
            </div>
          )
        })}

        {/* Ungrouped sessions flat under project */}
        {ungroupedSessions.map(renderSessionRow)}
      </div>
    )
  }

  const ungroupedProjects = projects
    .filter((p) => !p.groupId)
    .sort((a, b) => a.sortOrder - b.sortOrder)

  return (
    <aside className="panel left-sidebar">
      {/* Sleek Search & Governance Top Strip (no duplication with TitleBar) */}
      <div className="sidebar-search-bar">
        <div className="sidebar-search-input-wrap">
          <Search size={13} className="sidebar-search-icon" />
          <input
            data-sidebar-search="1"
            className="sidebar-search-input"
            placeholder="搜索会话… (Ctrl+K)"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="icon-btn sidebar-search-clear"
              title="清空搜索"
              onClick={() => setSearchQuery('')}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          className={`icon-btn ${batchMode ? 'is-active' : ''}`}
          title="批量整理会话"
          onClick={() => setBatchMode(!batchMode)}
        >
          <CheckSquare size={14} />
        </button>
        <button
          type="button"
          className={`icon-btn ${showArchived ? 'is-active' : ''}`}
          title={showArchived ? '隐藏已归档会话' : '显示已归档会话'}
          onClick={() => setShowArchived(!showArchived)}
        >
          <Archive size={14} />
        </button>
      </div>

      {/* Tag Filter Pills */}
      {(allTags.length > 0 || batchMode) && (
        <div className="sidebar-tag-strip">
          {allTags.length > 0 && (
            <>
              <button
                type="button"
                className={`tag-pill ${!activeTagFilter ? 'active' : ''}`}
                onClick={() => setActiveTagFilter(null)}
              >
                全部
              </button>
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`tag-pill ${activeTagFilter === tag ? 'active' : ''}`}
                  onClick={() => setActiveTagFilter(activeTagFilter === tag ? null : tag)}
                >
                  #{tag}
                </button>
              ))}
            </>
          )}

          {batchMode && (
            <div
              style={{
                width: '100%',
                marginTop: allTags.length > 0 ? 6 : 0,
                padding: 8,
                borderRadius: 8,
                background: 'var(--bg-2)',
                border: '1px solid var(--border)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 11,
                  color: 'var(--text-1)'
                }}
              >
                <span>已选 {selectedSessionIds.length} 个会话</span>
                <button
                  type="button"
                  className="ghost"
                  style={{ fontSize: 11, padding: '1px 5px' }}
                  onClick={() => setBatchMode(false)}
                >
                  完成
                </button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={() => void runBatchAction({ action: 'pin' })}
                >
                  批量 Pin
                </button>
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={() => void runBatchAction({ action: 'archive' })}
                >
                  批量归档
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={selectedSessionIds.length === 0 || !caps.canDeleteResources}
                  title={caps.canDeleteResources ? undefined : caps.deleteResourcesReason ?? undefined}
                  onClick={() => {
                    if (!caps.canDeleteResources) return
                    if (window.confirm(`确认批量删除已选 ${selectedSessionIds.length} 个会话？`)) {
                      void runBatchAction({ action: 'delete' })
                    }
                  }}
                >
                  批量删除
                </button>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                <input
                  placeholder="批量打标签"
                  value={batchTagInput}
                  onChange={(e) => setBatchTagInput(e.target.value)}
                  style={{ flex: 1, minWidth: 0, height: 26, fontSize: 11.5 }}
                />
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0 || !batchTagInput.trim()}
                  onClick={async () => {
                    await runBatchAction({ action: 'add-tag', tag: batchTagInput.trim() })
                    setBatchTagInput('')
                  }}
                >
                  打标
                </button>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                <select
                  value={batchTargetGroupId}
                  onChange={(e) => setBatchTargetGroupId(e.target.value)}
                  style={{ flex: 1, minWidth: 0, height: 26, fontSize: 11.5 }}
                >
                  <option value="">移至：未分组</option>
                  {sessionGroups
                    .filter((g) => !selectedProjectId || g.projectId === selectedProjectId)
                    .map((g) => (
                      <option key={g.id} value={g.id}>
                        移至分组：{g.name}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  disabled={selectedSessionIds.length === 0}
                  onClick={() =>
                    void runBatchAction({
                      action: 'move-group',
                      groupId: batchTargetGroupId || null
                    })
                  }
                >
                  移动
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Cross-Project Flat Active / Pinned Board (Pain point #3) */}
      <div className="sidebar-board">
        <div className="section-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Pin size={11} />
            活跃 / PIN 看板
          </span>
          <span className="badge" style={{ fontSize: 10 }}>
            {crossProjectBoard.length}
          </span>
        </div>
        {crossProjectBoard.length === 0 ? (
          <div style={{ color: 'var(--text-2)', fontSize: 11.5, padding: '2px 4px' }}>
            暂无运行中 / 待审批 / Pin 会话
          </div>
        ) : (
          crossProjectBoard.map((s) => {
            const proj = projectById.get(s.projectId)
            return (
              <div
                key={s.id}
                className={`board-item ${s.id === activeSessionId ? 'active' : ''}`}
                onClick={() => void selectSession(s.id)}
              >
                <span className={`status-dot ${s.status}`} title={STATUS_LABEL[s.status]} />
                <span className="board-proj-pill" title={proj?.rootPath}>
                  [{proj?.name ?? '项目'}]
                </span>
                <span className={`pill-engine ${s.engine}`}>{s.engine === 'agy' ? 'AGY' : 'CDX'}</span>
                <span className="ellipsis" title={s.title}>
                  {s.title}
                </span>
              </div>
            )
          })
        )}
      </div>

      {/* Fixed Custom Order Project Tree (Single-Layer Project Groups) */}
      <div className="scroll-area" style={{ padding: '8px 8px 12px' }}>
        <div className="section-title" style={{ padding: '0 4px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Layers size={11} />
            工作区项目
          </span>
          <span className="badge" style={{ fontSize: 10 }}>
            {projects.length}
          </span>
        </div>

        {projectGroups.map((pg) => {
          const members = projects
            .filter((p) => p.groupId === pg.id)
            .sort((a, b) => a.sortOrder - b.sortOrder)
          return (
            <div
              key={pg.id}
              style={{ marginBottom: 6 }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => void handleDropProject(pg.id)}
            >
              <div
                className="tree-row sidebar-project-group-row"
                onClick={() => void updateProjectGroup(pg.id, { collapsed: !pg.collapsed })}
              >
                {pg.collapsed ? (
                  <ChevronRight size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <ChevronDown size={13} style={{ flexShrink: 0 }} />
                )}
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 2,
                    background: pg.color,
                    flexShrink: 0
                  }}
                />
                <span className="ellipsis" style={{ fontWeight: 600 }}>
                  {pg.name}
                </span>
                <span className="badge" style={{ fontSize: 10 }}>
                  {members.length}
                </span>
                <div className="row-actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    disabled={!caps.canDeleteResources}
                    title={
                      caps.canDeleteResources
                        ? '删除项目分组（成员回退未分组，不删项目）'
                        : caps.deleteResourcesReason ?? '远端策略禁止删除'
                    }
                    onClick={(e) => {
                      e.stopPropagation()
                      if (!caps.canDeleteResources) return
                      void deleteProjectGroup(pg.id)
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
              {!pg.collapsed && (
                <div style={{ paddingLeft: 8 }}>{members.map(renderProjectNode)}</div>
              )}
            </div>
          )
        })}

        {/* Ungrouped projects drop zone */}
        <div onDragOver={(e) => e.preventDefault()} onDrop={() => void handleDropProject(null)}>
          {ungroupedProjects.map(renderProjectNode)}
        </div>
      </div>

      {/* Footer actions */}
      <div className="sidebar-footer">
        {showGroupInput && (
          <div style={{ display: 'flex', gap: 5 }}>
            <input
              placeholder="新建项目分组名（单层）"
              value={newProjectGroupName}
              autoFocus
              onChange={(e) => setNewProjectGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newProjectGroupName.trim()) {
                  void createProjectGroup(newProjectGroupName.trim())
                  setNewProjectGroupName('')
                  setShowGroupInput(false)
                } else if (e.key === 'Escape') {
                  setShowGroupInput(false)
                }
              }}
              style={{ flex: 1, minWidth: 0, height: 28, fontSize: 12 }}
            />
            <button
              type="button"
              className="primary"
              onClick={async () => {
                if (!newProjectGroupName.trim()) return
                await createProjectGroup(newProjectGroupName.trim())
                setNewProjectGroupName('')
                setShowGroupInput(false)
              }}
            >
              添加
            </button>
          </div>
        )}
        {showManualPath && (
          <div style={{ display: 'flex', gap: 5 }}>
            <input
              placeholder="输入本地目录路径..."
              value={manualPathInput}
              autoFocus
              onChange={(e) => setManualPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && manualPathInput.trim()) {
                  void addProject(manualPathInput.trim())
                  setManualPathInput('')
                  setShowManualPath(false)
                } else if (e.key === 'Escape') {
                  setShowManualPath(false)
                }
              }}
              style={{ flex: 1, minWidth: 0, height: 28, fontSize: 12 }}
            />
            <button
              type="button"
              className="primary"
              onClick={async () => {
                if (!manualPathInput.trim()) return
                await addProject(manualPathInput.trim())
                setManualPathInput('')
                setShowManualPath(false)
              }}
            >
              确定
            </button>
          </div>
        )}
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="primary"
            style={{ flex: 1 }}
            disabled={!caps.canManageHostProjects}
            title={caps.canManageHostProjects ? undefined : caps.hostProjectsReason ?? undefined}
            onClick={() => void addProjectViaDialog()}
          >
            <Plus size={13} />
            添加项目
          </button>
          <button
            type="button"
            title="新建项目分组（单层）"
            onClick={() => {
              setShowGroupInput(!showGroupInput)
              setShowManualPath(false)
            }}
          >
            <FolderPlus size={13} />
          </button>
          <button
            type="button"
            disabled={!caps.canManageHostProjects}
            title={
              caps.canManageHostProjects
                ? '手输目录路径添加项目'
                : caps.hostProjectsReason ?? '远程模式下禁止新增主机项目'
            }
            onClick={() => {
              setShowManualPath(!showManualPath)
              setShowGroupInput(false)
            }}
          >
            路径
          </button>
        </div>
      </div>
    </aside>
  )
}
