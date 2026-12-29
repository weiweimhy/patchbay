import React, { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Loader2, Plus, RefreshCw, X } from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import { resolveProjectSessionDefaults } from '@shared/sessionDefaults'
import type { RemoteEffectivePolicy } from '@shared/gateway'
import {
  decodeApprovalCountSig,
  decodeTruthyIdSig,
  encodeApprovalCountSig,
  encodeTruthyIdSig
} from '@shared/runtimeGuards'
import type { Session } from '@shared/types'
import { useChatStore } from '../stores/chatStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { getAllowedMobileModes, getBoardSessions } from './weakNetworkHelpers'

interface MobileBoardTabProps {
  policy: RemoteEffectivePolicy | null
  readOnlyDegraded: boolean
  onOpenSession: (sessionId: string) => void
  onOpenChanges: () => void
}

const STATUS_LABEL: Record<Session['status'], string> = {
  idle: '空闲',
  running: '运行中',
  'waiting-approval': '等审批',
  'waiting-input': '待确认',
  'completed-unread': '已完成未读',
  error: '报错'
}

const MODE_LABEL: Record<UnifiedMode, string> = {
  'read-only': '只读',
  'approve-edits': '审批',
  auto: '自动',
  turbo: '完全权限'
}

function formatRelativeTime(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

export const MobileBoardTab: React.FC<MobileBoardTabProps> = ({
  policy,
  readOnlyDegraded,
  onOpenSession,
  onOpenChanges
}) => {
  const {
    projects,
    sessions,
    selectedProjectId,
    activeSessionId,
    settings,
    loading: workspaceLoading,
    error: workspaceError,
    selectProject,
    createSession,
    refreshWorkspace
  } = useWorkspaceStore(
    useShallow((s) => ({
      projects: s.projects,
      sessions: s.sessions,
      selectedProjectId: s.selectedProjectId,
      activeSessionId: s.activeSessionId,
      settings: s.settings,
      loading: s.loading,
      error: s.error,
      selectProject: s.selectProject,
      createSession: s.createSession,
      refreshWorkspace: s.refreshWorkspace
    }))
  )
  const approvalCountSig = useChatStore((s) => encodeApprovalCountSig(s.approvalsBySession))
  const sendingSig = useChatStore((s) => encodeTruthyIdSig(s.sendingBySession))
  const approvalsBySession = useMemo(
    () => decodeApprovalCountSig(approvalCountSig),
    [approvalCountSig]
  )
  const sendingBySession = useMemo(() => decodeTruthyIdSig(sendingSig), [sendingSig])

  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState<string>('all')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [relativeNow, setRelativeNow] = useState(() => Date.now())
  const [showCreateForm, setShowCreateForm] = useState(false)
  const [newProjectId, setNewProjectId] = useState<string>('')
  const [newEngine, setNewEngine] = useState<EngineId>(settings?.defaultEngine ?? 'agy')
  const [newMode, setNewMode] = useState<UnifiedMode>('approve-edits')
  const [newTitle, setNewTitle] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const timer = window.setInterval(() => setRelativeNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const allowedModes = useMemo(() => getAllowedMobileModes(policy), [policy])
  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])

  // Incorporate live approvalsBySession into priority sorting
  const boardSessions = useMemo(
    () => getBoardSessions(sessions, approvalsBySession),
    [sessions, approvalsBySession]
  )

  const priorityBoard = useMemo(
    () =>
      boardSessions.filter(
        (s) =>
          s.status === 'waiting-approval' ||
          s.status === 'running' ||
          Boolean(sendingBySession[s.id]) ||
          s.status === 'error' ||
          s.unread ||
          s.status === 'completed-unread' ||
          s.pinned ||
          (approvalsBySession[s.id]?.length ?? 0) > 0
      ),
    [boardSessions, approvalsBySession, sendingBySession]
  )

  const priorityIdSet = useMemo(() => new Set(priorityBoard.map((s) => s.id)), [priorityBoard])
  const isFilterActive = query.trim().length > 0 || projectFilter !== 'all'

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase()
    return boardSessions.filter((s) => {
      if (projectFilter !== 'all' && s.projectId !== projectFilter) return false
      if (!q) return true
      const proj = projectById.get(s.projectId)
      const hay = `${s.title} ${proj?.name ?? ''} ${s.tags.join(' ')}`.toLowerCase()
      return hay.includes(q)
    })
  }, [boardSessions, projectFilter, query, projectById])

  // Deduplicate lower list when no search/project filter is active so cards aren't repeated
  const lowerListSessions = useMemo(() => {
    if (isFilterActive) return filteredSessions
    return filteredSessions.filter((s) => !priorityIdSet.has(s.id))
  }, [isFilterActive, filteredSessions, priorityIdSet])

  const handleRefresh = async () => {
    setRefreshing(true)
    setRefreshError(null)
    try {
      await refreshWorkspace()
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshing(false)
    }
  }

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault()
    const targetProjectId = newProjectId || selectedProjectId || projects[0]?.id
    if (!targetProjectId) {
      setCreateError('当前主机暂无可用项目，请先在桌面主机端添加项目。')
      return
    }
    setCreating(true)
    setCreateError(null)
    try {
      const targetProject = projects.find((p) => p.id === targetProjectId)
      const defaults = resolveProjectSessionDefaults(targetProject, settings, {
        targetEngine: newEngine,
        canUseAutoMode: allowedModes.includes('auto'),
        canUseTurboMode: allowedModes.includes('turbo')
      })
      const safeMode = allowedModes.includes(newMode) ? newMode : 'approve-edits'
      const created = await createSession({
        projectId: targetProjectId,
        engine: newEngine,
        model: defaults.model,
        mode: safeMode,
        title: newTitle.trim() || undefined
      })
      setNewTitle('')
      setShowCreateForm(false)
      onOpenSession(created.id)
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="mobile-tab-page">
      <div className="mobile-section-bar">
        <input
          type="search"
          className="mobile-search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索会话标题、项目或标签…"
        />
        <button
          type="button"
          className="mobile-touch-btn"
          disabled={refreshing}
          title={readOnlyDegraded ? '尝试在恢复期间重新拉取工作区状态' : '刷新工作区状态'}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : ''} />
          <span>{refreshing ? '刷新中' : '刷新'}</span>
        </button>
        <button
          type="button"
          className="primary mobile-touch-btn"
          disabled={readOnlyDegraded || projects.length === 0}
          onClick={() => {
            setCreateError(null)
            if (!showCreateForm) {
              const targetProjectId = selectedProjectId ?? projects[0]?.id ?? ''
              const targetProject = projects.find((p) => p.id === targetProjectId)
              const defaults = resolveProjectSessionDefaults(targetProject, settings, {
                canUseAutoMode: allowedModes.includes('auto'),
                canUseTurboMode: allowedModes.includes('turbo')
              })
              setNewProjectId(targetProjectId)
              setNewEngine(defaults.engine)
              setNewMode(allowedModes.includes(defaults.mode) ? defaults.mode : 'approve-edits')
              setShowCreateForm(true)
            } else {
              setShowCreateForm(false)
            }
          }}
        >
          <Plus size={14} />
          <span>新会话</span>
        </button>
      </div>

      {(refreshError || workspaceError) && (
        <div className="mobile-error-banner mobile-dismissible-banner">
          <span>
            {refreshError ? `刷新失败：${refreshError}` : `工作区同步异常：${workspaceError}`}
          </span>
          <div className="mobile-banner-actions">
            <button
              type="button"
              className="mobile-inline-retry"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              {refreshing ? '重试中…' : '重试'}
            </button>
            {refreshError && (
              <button
                type="button"
                className="mobile-inline-close"
                aria-label="关闭刷新错误提示"
                onClick={() => setRefreshError(null)}
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>
      )}

      {workspaceLoading && projects.length === 0 && sessions.length === 0 && (
        <div className="mobile-empty-card">正在加载工作区项目与会话…</div>
      )}

      {showCreateForm && (
        <form className="mobile-card mobile-create-card" onSubmit={(e) => void handleCreateSession(e)}>
          <div className="mobile-card-title">新建远程会话</div>
          {createError && <div className="mobile-error-banner">{createError}</div>}
          <label className="mobile-field">
            <span>所属项目</span>
            <select
              value={newProjectId || selectedProjectId || projects[0]?.id || ''}
              onChange={(e) => setNewProjectId(e.target.value)}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} [{p.vcsType.toUpperCase()}]
                </option>
              ))}
            </select>
          </label>
          <div className="mobile-inline-grid">
            <label className="mobile-field">
              <span>引擎</span>
              <select value={newEngine} onChange={(e) => setNewEngine(e.target.value as EngineId)}>
                <option value="agy">AGY</option>
                <option value="codex">Codex</option>
                <option value="workbuddy">WorkBuddy</option>
              </select>
            </label>
            <label className="mobile-field">
              <span>权限模式</span>
              <select
                value={allowedModes.includes(newMode) ? newMode : 'approve-edits'}
                onChange={(e) => setNewMode(e.target.value as UnifiedMode)}
              >
                {allowedModes.map((m) => (
                  <option key={m} value={m}>
                    {MODE_LABEL[m]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="mobile-field">
            <span>会话标题（可选）</span>
            <input
              type="text"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="留空将使用默认标题"
            />
          </label>
          {policy?.forceApprovalForRemote !== false && (
            <div className="mobile-muted-hint">
              主机策略启用了「远端强制审批」，已自动禁用 <code>auto</code> 自动执行模式。
            </div>
          )}
          <div className="mobile-row-actions">
            <button
              type="button"
              className="mobile-touch-btn"
              onClick={() => {
                setCreateError(null)
                setShowCreateForm(false)
              }}
            >
              取消
            </button>
            <button type="submit" className="primary mobile-touch-btn" disabled={creating}>
              {creating ? '创建中…' : '创建并进入对话'}
            </button>
          </div>
        </form>
      )}

      {/* Cross-project active / waiting-approval / pinned board */}
      <section className="mobile-section">
        <div className="mobile-section-heading">
          <span>跨项目活跃与待审批看板</span>
          <span className="badge">{priorityBoard.length}</span>
        </div>
        {priorityBoard.length === 0 ? (
          <div className="mobile-empty-card">当前暂无活跃、待审批或置顶会话。</div>
        ) : (
          <div className="mobile-card-list">
            {priorityBoard.map((s) => {
              const proj = projectById.get(s.projectId)
              const pendingCount = approvalsBySession[s.id]?.length ?? 0
              const isWaiting = s.status === 'waiting-approval' || pendingCount > 0
              const isRunning = !isWaiting && (s.status === 'running' || Boolean(sendingBySession[s.id]))
              const isError = !isWaiting && !isRunning && s.status === 'error'
              const isUnread = !isWaiting && !isRunning && !isError && (s.unread || s.status === 'completed-unread')
              const effectiveStatusLabel = isWaiting
                ? '等审批'
                : isRunning
                  ? '运行中'
                  : isUnread
                    ? '已完成未读'
                    : STATUS_LABEL[s.status]
              const statusToneCls = isWaiting
                ? 'is-waiting'
                : isRunning
                  ? 'is-running'
                  : isError
                    ? 'is-error'
                    : isUnread
                      ? 'is-unread'
                      : ''
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`mobile-session-card ${s.id === activeSessionId ? 'active' : ''} ${
                    isWaiting ? 'waiting' : isRunning ? 'running' : isUnread ? 'unread' : ''
                  }`}
                  onClick={() => onOpenSession(s.id)}
                >
                  <div className="mobile-session-top">
                    {isRunning ? (
                      <Loader2 size={13} strokeWidth={2.4} className="spin status-running-spinner" aria-hidden="true" />
                    ) : (
                      <span
                        className={`status-dot ${
                          isWaiting ? 'waiting-approval' : isUnread ? 'completed-unread' : s.status
                        }`}
                      />
                    )}
                    <span className="project-badge" title={proj?.name ?? '未知项目'}>
                      [{proj?.name ?? '未知项目'}]
                    </span>
                    <span className={`badge ${s.engine}`}>
                      {s.engine === 'agy' ? 'AGY' : s.engine === 'codex' ? 'CDX' : 'WB'}
                    </span>
                    <span className={`mobile-status-chip ${statusToneCls}`}>{effectiveStatusLabel}</span>
                    {pendingCount > 0 && (
                      <span className="mobile-approval-pill">待审批 {pendingCount}</span>
                    )}
                    {s.pinned && <span className="badge">Pin</span>}
                    {isUnread && <span className="mobile-unread-dot" title="已完成未读" />}
                  </div>
                  <div className="mobile-session-title">{s.title}</div>
                  {s.tags && s.tags.length > 0 && (
                    <div className="mobile-session-tags">
                      {s.tags.slice(0, 3).map((tag) => (
                        <span key={tag} className="mobile-tag-pill">
                          #{tag}
                        </span>
                      ))}
                      {s.tags.length > 3 && (
                        <span className="mobile-tag-pill">+{s.tags.length - 3}</span>
                      )}
                    </div>
                  )}
                  <div className="mobile-session-meta">
                    <span>模式：{MODE_LABEL[s.mode]}</span>
                    <span>{formatRelativeTime(s.lastActiveAt, relativeNow)}</span>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* Project pills & deduplicated remaining/filtered sessions */}
      <section className="mobile-section">
        <div className="mobile-section-heading">
          <span>{isFilterActive ? '筛选结果' : '项目与其他会话'}</span>
          <span className="badge">{lowerListSessions.length}</span>
        </div>

        <div className="mobile-chip-row">
          <button
            type="button"
            className={`mobile-chip ${projectFilter === 'all' ? 'active' : ''}`}
            onClick={() => setProjectFilter('all')}
          >
            全部项目 ({projects.length})
          </button>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`mobile-chip ${projectFilter === p.id ? 'active' : ''}`}
              onClick={() => {
                setProjectFilter(p.id)
                selectProject(p.id)
              }}
            >
              {p.name}
            </button>
          ))}
        </div>

        {projectFilter !== 'all' && (
          <div className="mobile-project-quickbar">
            <span className="ellipsis">
              当前项目：{projectById.get(projectFilter)?.name ?? ''}（
              {projectById.get(projectFilter)?.vcsType.toUpperCase() ?? 'NONE'}）
            </span>
            <button type="button" className="ghost mobile-touch-btn" onClick={onOpenChanges}>
              查看项目改动与历史 →
            </button>
          </div>
        )}

        {lowerListSessions.length === 0 ? (
          <div className="mobile-empty-card">
            {!isFilterActive && filteredSessions.length > 0
              ? '全部会话已在上方活跃/待审批看板中展示。'
              : '没有匹配的会话记录。'}
          </div>
        ) : (
          <div className="mobile-card-list">
            {lowerListSessions.map((s) => {
              const proj = projectById.get(s.projectId)
              const pendingCount = approvalsBySession[s.id]?.length ?? 0
              const isWaiting = s.status === 'waiting-approval' || pendingCount > 0
              const isRunning = !isWaiting && (s.status === 'running' || Boolean(sendingBySession[s.id]))
              const isError = !isWaiting && !isRunning && s.status === 'error'
              const isUnread = !isWaiting && !isRunning && !isError && (s.unread || s.status === 'completed-unread')
              const statusToneCls = isWaiting
                ? 'is-waiting'
                : isRunning
                  ? 'is-running'
                  : isError
                    ? 'is-error'
                    : isUnread
                      ? 'is-unread'
                      : ''
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`mobile-session-card ${s.id === activeSessionId ? 'active' : ''} ${
                    isWaiting ? 'waiting' : isRunning ? 'running' : isUnread ? 'unread' : ''
                  }`}
                  onClick={() => onOpenSession(s.id)}
                >
                  <div className="mobile-session-top">
                    {isRunning ? (
                      <Loader2 size={13} strokeWidth={2.4} className="spin status-running-spinner" aria-hidden="true" />
                    ) : (
                      <span
                        className={`status-dot ${
                          isWaiting ? 'waiting-approval' : isUnread ? 'completed-unread' : s.status
                        }`}
                      />
                    )}
                    <span className="project-badge" title={proj?.name ?? '未知项目'}>
                      [{proj?.name ?? '未知项目'}]
                    </span>
                    <span className={`badge ${s.engine}`}>
                      {s.engine === 'agy' ? 'AGY' : s.engine === 'codex' ? 'CDX' : 'WB'}
                    </span>
                    <span className={`mobile-status-chip ${statusToneCls}`}>
                      {isWaiting ? '等审批' : isRunning ? '运行中' : isUnread ? '已完成未读' : STATUS_LABEL[s.status]}
                    </span>
                    {pendingCount > 0 && (
                      <span className="mobile-approval-pill">待审批 {pendingCount}</span>
                    )}
                    {isUnread && <span className="mobile-unread-dot" title="已完成未读" />}
                  </div>
                  <div className="mobile-session-title">{s.title}</div>
                  {s.tags && s.tags.length > 0 && (
                    <div className="mobile-session-tags">
                      {s.tags.slice(0, 3).map((tag) => (
                        <span key={tag} className="mobile-tag-pill">
                          #{tag}
                        </span>
                      ))}
                      {s.tags.length > 3 && (
                        <span className="mobile-tag-pill">+{s.tags.length - 3}</span>
                      )}
                    </div>
                  )}
                  <div className="mobile-session-meta">
                    <span>{s.model ?? '默认模型'}</span>
                    <span>{formatRelativeTime(s.lastActiveAt, relativeNow)}</span>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
