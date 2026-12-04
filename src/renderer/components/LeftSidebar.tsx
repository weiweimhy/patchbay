import React, { useMemo, useState } from 'react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type { Project, Session } from '@shared/types'
import { useRemoteCapabilities, useRemoteHostStore } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge } from '../transport/ElectronIpcTransport'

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
    deleteSession,
    setSettingsOpen,
    setUsageReportOpen
  } = useWorkspaceStore()
  const caps = useRemoteCapabilities()
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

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

  // Flat cross-project active / pinned board (Invariant #1: ALWAYS shows [Project Badge] + Engine + Status)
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
        className={`tree-row ${isActive ? 'active' : ''}`}
        style={{ paddingLeft: 18 }}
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
        <span className={`badge ${s.engine}`}>{s.engine === 'agy' ? 'AGY' : 'CDX'}</span>
        {s.parentSessionId && (
          <span
            className="badge"
            style={{ fontSize: 10, padding: '1px 4px', opacity: 0.85 }}
            title="由其他引擎会话切引擎续接而来"
          >
            ↳
          </span>
        )}
        <span className="ellipsis" title={s.title}>
          {s.title}
        </span>
        {s.tags.slice(0, 2).map((t) => (
          <span key={t} className="badge" style={{ fontSize: 10 }}>
            #{t}
          </span>
        ))}
        <button
          className="ghost"
          title={s.pinned ? '取消 Pin' : 'Pin 到跨项目看板（免 TTL 自动清理）'}
          onClick={(e) => {
            e.stopPropagation()
            void updateSession(s.id, { pinned: !s.pinned })
          }}
        >
          {s.pinned ? '📌' : '☆'}
        </button>
        <button
          className="ghost"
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
          ×
        </button>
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
        style={{ marginBottom: 6 }}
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
          className={`tree-row ${isSelected ? 'active' : ''}`}
          onClick={() => selectProject(project.id)}
        >
          <span style={{ fontWeight: 700 }} className="ellipsis" title={project.rootPath}>
            {project.name}
          </span>
          {project.vcsType !== 'none' && (
            <span className={`badge ${project.vcsType}`}>{project.vcsType.toUpperCase()}</span>
          )}
          <button
            className="ghost"
            title="新建对话分组（单层）"
            onClick={(e) => {
              e.stopPropagation()
              setNewSessionGroupForProject(
                newSessionGroupForProject === project.id ? null : project.id
              )
            }}
          >
            📁+
          </button>
          <button
            className="ghost"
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
            +
          </button>
        </div>

        {newSessionGroupForProject === project.id && (
          <div style={{ display: 'flex', gap: 4, padding: '4px 12px' }}>
            <input
              placeholder="对话分组名（单层）"
              value={newSessionGroupName}
              onChange={(e) => setNewSessionGroupName(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button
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
          <div
            style={{
              margin: '4px 10px',
              padding: 8,
              background: 'var(--bg-0)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              display: 'flex',
              flexDirection: 'column',
              gap: 6
            }}
          >
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                value={newSessionEngine}
                onChange={(e) => setNewSessionEngine(e.target.value as EngineId)}
                style={{ flex: 1 }}
              >
                <option value="agy">Antigravity (agy)</option>
                <option value="codex">Codex (app-server)</option>
              </select>
              <select
                value={!caps.canUseAutoMode && newSessionMode === 'auto' ? 'approve-edits' : newSessionMode}
                onChange={(e) => setNewSessionMode(e.target.value as UnifiedMode)}
                style={{ flex: 1 }}
              >
                <option value="read-only">🔒 只读</option>
                <option value="approve-edits">✋ 审批</option>
                <option value="auto" disabled={!caps.canUseAutoMode}>
                  {caps.canUseAutoMode ? '⚡ 自动' : '⚡ 自动（远端策略禁用）'}
                </option>
              </select>
            </div>
            <input
              placeholder="模型 ID（留空用 CLI 默认）"
              value={newSessionModel}
              onChange={(e) => setNewSessionModel(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <button onClick={() => setNewSessionForProject(null)}>取消</button>
              <button
                className="primary"
                onClick={async () => {
                  await createSession({
                    projectId: project.id,
                    engine: newSessionEngine,
                    model: newSessionModel.trim() || null,
                    mode: !caps.canUseAutoMode && newSessionMode === 'auto' ? 'approve-edits' : newSessionMode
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
              style={{ marginLeft: 8 }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.stopPropagation()
                void handleDropSession(project.id, sg.id)
              }}
            >
              <div
                className="tree-row"
                style={{ fontSize: 12, color: 'var(--text-1)' }}
                onClick={() => void updateSessionGroup(sg.id, { collapsed: !sg.collapsed })}
              >
                <span>{sg.collapsed ? '▸' : '▾'}</span>
                <span className="ellipsis">{sg.name}</span>
                <span className="badge">{groupSessions.length}</span>
                <button
                  className="ghost"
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
                  ×
                </button>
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
    <aside className="panel">
      <div className="panel-header">
        <strong style={{ letterSpacing: '0.03em' }}>PATCHBAY</strong>
        <div style={{ display: 'flex', gap: 4 }}>
          {isLocalElectron && (
            <button
              className="ghost"
              title={
                caps.isRemote
                  ? '管理远程主机连接或切回本地工作台'
                  : '作为副机连接远程主力机（Remote Host 模式）'
              }
              style={caps.isRemote ? { color: 'var(--accent)' } : undefined}
              onClick={openConnectView}
            >
              {caps.isRemote ? '远程●' : '远程'}
            </button>
          )}
          <button
            className="ghost"
            title="多维 Token 账本与配额观测报表"
            onClick={() => setUsageReportOpen(true)}
          >
            账本
          </button>
          <button
            className="ghost"
            title="批量整理会话"
            onClick={() => setBatchMode(!batchMode)}
            style={batchMode ? { color: 'var(--accent)' } : undefined}
          >
            整理
          </button>
          <button className="ghost" title="设置中心" onClick={() => setSettingsOpen(true)}>
            ⚙
          </button>
        </div>
      </div>

      {/* Cross-Project Flat Active / Pinned Board */}
      <div className="sidebar-section" style={{ maxHeight: 190, overflowY: 'auto' }}>
        <div className="section-title">
          <span>跨项目活跃 / PIN 看板</span>
          <span>{crossProjectBoard.length}</span>
        </div>
        {crossProjectBoard.length === 0 ? (
          <div style={{ color: 'var(--text-2)', fontSize: 12, padding: '2px 4px' }}>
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
                <span
                  className="badge"
                  style={{
                    background: 'rgba(59, 130, 246, 0.22)',
                    color: '#bfdbfe',
                    maxWidth: 88,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                  title={proj?.rootPath}
                >
                  [{proj?.name ?? '项目'}]
                </span>
                <span className={`badge ${s.engine}`}>{s.engine === 'agy' ? 'AGY' : 'CDX'}</span>
                <span className="ellipsis" title={s.title}>
                  {s.title}
                </span>
              </div>
            )
          })
        )}
      </div>

      {/* Search, Tag Filters & Batch Governance */}
      <div className="sidebar-section" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <input
          placeholder="搜索会话 / 标签 / 项目..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <button
            className="ghost"
            style={{ fontSize: 11, color: !activeTagFilter ? 'var(--accent)' : 'var(--text-2)' }}
            onClick={() => setActiveTagFilter(null)}
          >
            全部
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              className="ghost"
              style={{
                fontSize: 11,
                color: activeTagFilter === tag ? 'var(--accent)' : 'var(--text-2)'
              }}
              onClick={() => setActiveTagFilter(activeTagFilter === tag ? null : tag)}
            >
              #{tag}
            </button>
          ))}
          <label
            style={{
              marginLeft: 'auto',
              fontSize: 11,
              color: 'var(--text-2)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3
            }}
          >
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
            />
            归档
          </label>
        </div>

        {batchMode && (
          <div
            style={{
              padding: 6,
              borderRadius: 6,
              background: 'var(--bg-0)',
              border: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 5
            }}
          >
            <div style={{ fontSize: 11, color: 'var(--text-1)' }}>
              已选 {selectedSessionIds.length} 个会话
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              <button
                disabled={selectedSessionIds.length === 0}
                onClick={() => void runBatchAction({ action: 'pin' })}
              >
                批量 Pin
              </button>
              <button
                disabled={selectedSessionIds.length === 0}
                onClick={() => void runBatchAction({ action: 'archive' })}
              >
                批量归档
              </button>
              <button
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
                style={{ flex: 1, minWidth: 0 }}
              />
              <button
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
                style={{ flex: 1, minWidth: 0 }}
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

      {/* Fixed Custom Order Project Tree (Single-Layer Project Groups) */}
      <div className="scroll-area" style={{ padding: 8 }}>
        <div className="section-title">
          <span>项目树（固定自定义序）</span>
          <span>{projects.length}</span>
        </div>

        {projectGroups.map((pg) => {
          const members = projects
            .filter((p) => p.groupId === pg.id)
            .sort((a, b) => a.sortOrder - b.sortOrder)
          return (
            <div
              key={pg.id}
              style={{ marginBottom: 8 }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => void handleDropProject(pg.id)}
            >
              <div
                className="tree-row"
                style={{ fontSize: 12, color: 'var(--text-1)' }}
                onClick={() => void updateProjectGroup(pg.id, { collapsed: !pg.collapsed })}
              >
                <span>{pg.collapsed ? '▸' : '▾'}</span>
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
                <span className="badge">{members.length}</span>
                <button
                  className="ghost"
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
                  ×
                </button>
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
      <div
        style={{
          padding: 8,
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-0)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6
        }}
      >
        {showGroupInput && (
          <div style={{ display: 'flex', gap: 4 }}>
            <input
              placeholder="新建项目分组名（单层）"
              value={newProjectGroupName}
              onChange={(e) => setNewProjectGroupName(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button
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
          <div style={{ display: 'flex', gap: 4 }}>
            <input
              placeholder="输入本地目录路径..."
              value={manualPathInput}
              onChange={(e) => setManualPathInput(e.target.value)}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button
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
            className="primary"
            style={{ flex: 1 }}
            disabled={!caps.canManageHostProjects}
            title={caps.canManageHostProjects ? undefined : caps.hostProjectsReason ?? undefined}
            onClick={() => void addProjectViaDialog()}
          >
            + 添加项目
          </button>
          <button onClick={() => setShowGroupInput(!showGroupInput)}>+ 分组</button>
          <button
            disabled={!caps.canManageHostProjects}
            title={
              caps.canManageHostProjects
                ? '手输目录路径'
                : caps.hostProjectsReason ?? '远程模式下禁止新增主机项目'
            }
            onClick={() => setShowManualPath(!showManualPath)}
          >
            路径
          </button>
        </div>
      </div>
    </aside>
  )
}
