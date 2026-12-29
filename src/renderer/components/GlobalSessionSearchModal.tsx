import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/10-modals-settings.css'
import {
  Archive,
  Clock,
  CornerDownLeft,
  FolderOpen,
  Loader2,
  MessageSquare,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import type { EngineId } from '@shared/events'
import type {
  SessionMessageSearchHit,
  SessionMessageSearchResult,
  SessionSearchIndexStatus,
  SessionSearchMatchedField
} from '@shared/types'
import { useDialogStore } from '../stores/dialogStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  buildSearchSnippetSegments,
  useGlobalSearchStore
} from '../utils/globalSearchStore'
import { ModalShell } from './ModalShell'

const SEARCH_DEBOUNCE_MS = 150

function formatHitTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const now = new Date()
  const sameYear = d.getFullYear() === now.getFullYear()
  const pad = (n: number) => String(n).padStart(2, '0')
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return sameYear ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`
}

function formatRoleLabel(role: SessionMessageSearchHit['role']): string {
  switch (role) {
    case 'user':
      return '用户'
    case 'assistant':
      return '助手'
    case 'checkpoint':
      return '压缩摘要'
    case 'system':
      return '系统'
    default:
      return role
  }
}

function formatFieldLabel(field: SessionSearchMatchedField): string | null {
  switch (field) {
    case 'thinking':
      return '思考过程'
    case 'toolCalls':
      return '工具调用'
    case 'steps':
      return '执行步骤'
    default:
      return null
  }
}

export interface SearchEngineBadgeInfo {
  label: 'FTS5' | '建索引中' | '内存降级'
  tone: 'fts5' | 'indexing' | 'fallback'
  title: string
}

export function resolveSearchEngineBadge(
  result: Pick<SessionMessageSearchResult, 'searchEngine' | 'indexState'> | null,
  status?: SessionSearchIndexStatus | null
): SearchEngineBadgeInfo | null {
  const indexState = result?.indexState ?? status?.state ?? null
  const engine = result?.searchEngine ?? status?.engine ?? null

  if (indexState === 'indexing' || status?.rebuilding) {
    return {
      label: '建索引中',
      tone: 'indexing',
      title: 'SQLite FTS5 全文索引正在后台增量构建，当前搜索会自动补全未索引会话'
    }
  }
  if (
    engine === 'fts5' ||
    engine === 'fts5-hybrid' ||
    (indexState === 'ready' && engine !== 'memory-fallback')
  ) {
    return {
      label: 'FTS5',
      tone: 'fts5',
      title:
        engine === 'fts5-hybrid'
          ? 'SQLite FTS5 持久化索引（短词混合加速）'
          : 'SQLite FTS5 持久化全文索引加速中'
    }
  }
  if (
    engine === 'memory-fallback' ||
    indexState === 'degraded-memory' ||
    indexState === 'disabled'
  ) {
    return {
      label: '内存降级',
      tone: 'fallback',
      title: status?.degradedReason
        ? `FTS5 已降级为内存搜索：${status.degradedReason}`
        : '当前使用内存缓存与流式扫描（可在设置页重建 FTS5 索引）'
    }
  }
  return null
}

export const GlobalSessionSearchModal: React.FC = () => {
  const open = useGlobalSearchStore((s) => s.open)
  const initialQuery = useGlobalSearchStore((s) => s.initialQuery)
  const recentQueries = useGlobalSearchStore((s) => s.recentQueries)
  const closeModal = useGlobalSearchStore((s) => s.closeModal)
  const recordHistory = useGlobalSearchStore((s) => s.recordHistory)
  const removeHistoryItem = useGlobalSearchStore((s) => s.removeHistoryItem)
  const clearHistory = useGlobalSearchStore((s) => s.clearHistory)
  const requestJump = useGlobalSearchStore((s) => s.requestJump)

  const projects = useWorkspaceStore((s) => s.projects)
  const selectedProjectId = useWorkspaceStore((s) => s.selectedProjectId)
  const selectSession = useWorkspaceStore((s) => s.selectSession)
  const refreshWorkspace = useWorkspaceStore((s) => s.refreshWorkspace)
  const setShowArchived = useWorkspaceStore((s) => s.setShowArchived)

  const [query, setQuery] = useState('')
  const [projectFilter, setProjectFilter] = useState<string>('')
  const [engineFilter, setEngineFilter] = useState<EngineId | 'all'>('all')
  const [includeArchived, setIncludeArchived] = useState(true)
  const [includeSideChats, setIncludeSideChats] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<SessionMessageSearchResult | null>(null)
  const [indexStatus, setIndexStatus] = useState<SessionSearchIndexStatus | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const reqSeqRef = useRef(0)
  const debounceRef = useRef<number | null>(null)

  const trimmedQuery = query.trim()
  const hits = useMemo(() => result?.hits ?? [], [result])

  // Reset transient state when opened
  useEffect(() => {
    if (!open) {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
      reqSeqRef.current += 1
      setLoading(false)
      return
    }
    if (initialQuery) {
      setQuery(initialQuery)
    }
    setActiveIndex(0)
    setActiveHistoryIndex(-1)
    setError(null)
    let cancelled = false
    if (typeof transport.getSearchIndexStatus === 'function') {
      void transport
        .getSearchIndexStatus()
        .then((status) => {
          if (!cancelled) setIndexStatus(status)
        })
        .catch(() => {
          // Remote read-only clients deny getSearchIndexStatus; badge falls back to search result metadata.
        })
    }
    window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => {
      cancelled = true
    }
  }, [open, initialQuery])

  const executeSearch = useCallback(
    async (rawQuery: string) => {
      const normalized = rawQuery.trim()
      const seq = ++reqSeqRef.current
      if (!normalized) {
        setResult(null)
        setLoading(false)
        setError(null)
        setActiveIndex(0)
        return
      }
      setLoading(true)
      setError(null)
      try {
        const res = await transport.searchSessionMessages({
          query: normalized,
          projectId: projectFilter || null,
          engine: engineFilter === 'all' ? null : engineFilter,
          limit: 50,
          includeArchived,
          includeSideChats
        })
        if (seq !== reqSeqRef.current) return
        setResult(res)
        setActiveIndex(0)
      } catch (err) {
        if (seq !== reqSeqRef.current) return
        setError(err instanceof Error ? err.message : String(err))
        setResult(null)
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false)
        }
      }
    },
    [projectFilter, engineFilter, includeArchived, includeSideChats]
  )

  useEffect(() => {
    if (!open) return
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    if (!trimmedQuery) {
      reqSeqRef.current += 1
      setResult(null)
      setLoading(false)
      setError(null)
      setActiveIndex(0)
      return
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      void executeSearch(trimmedQuery)
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
    }
  }, [open, trimmedQuery, executeSearch])

  // Capture-phase Escape handler so Esc always closes the search modal even if a background
  // non-modal popover/drawer registered a listener or re-pushed onto modalEscapeStack.
  useEffect(() => {
    if (!open) return
    const onEscapeKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const isEsc =
        e.key === 'Escape' ||
        e.key === 'Esc' ||
        (e.code === 'Escape' && e.key !== 'Process')
      if (!isEsc) return
      if (useDialogStore.getState().active) return
      e.preventDefault()
      e.stopPropagation()
      closeModal()
    }
    window.addEventListener('keydown', onEscapeKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onEscapeKeyDown, true)
    }
  }, [open, closeModal])

  // Keep active search result scrolled into view
  useEffect(() => {
    if (!open || hits.length === 0) return
    const container = listRef.current
    if (!container) return
    const activeEl = container.querySelector<HTMLElement>(`[data-global-search-idx="${activeIndex}"]`)
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activeIndex, hits.length])

  const handleSelectHit = useCallback(
    async (hit: SessionMessageSearchHit) => {
      if (trimmedQuery) {
        recordHistory(trimmedQuery)
      }
      requestJump({
        sessionId: hit.sessionId,
        messageIndex: hit.messageIndex,
        messageId: hit.messageId,
        matchedField: hit.matchedField
      })
      closeModal()
      if (hit.archived) {
        setShowArchived(true)
      }
      const ws = useWorkspaceStore.getState()
      if (!ws.sessions.some((s) => s.id === hit.sessionId)) {
        await refreshWorkspace().catch(() => {})
      }
      await selectSession(hit.sessionId)
    },
    [
      trimmedQuery,
      recordHistory,
      requestJump,
      closeModal,
      setShowArchived,
      refreshWorkspace,
      selectSession
    ]
  )

  const handleApplyHistory = useCallback(
    (term: string) => {
      setQuery(term)
      setActiveHistoryIndex(-1)
      recordHistory(term)
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current)
        debounceRef.current = null
      }
      void executeSearch(term)
      window.requestAnimationFrame(() => {
        inputRef.current?.focus()
      })
    },
    [recordHistory, executeSearch]
  )

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return

      if (
        e.key === 'Escape' ||
        e.key === 'Esc' ||
        (e.code === 'Escape' && e.key !== 'Process')
      ) {
        if (!useDialogStore.getState().active) {
          e.preventDefault()
          e.stopPropagation()
          closeModal()
        }
        return
      }

      if (!trimmedQuery) {
        if (recentQueries.length === 0) return
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setActiveHistoryIndex((prev) => (prev + 1) % recentQueries.length)
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setActiveHistoryIndex((prev) =>
            prev <= 0 ? recentQueries.length - 1 : prev - 1
          )
          return
        }
        if (e.key === 'Enter' && activeHistoryIndex >= 0 && recentQueries[activeHistoryIndex]) {
          e.preventDefault()
          handleApplyHistory(recentQueries[activeHistoryIndex]!)
          return
        }
        return
      }

      if (e.key === 'ArrowDown') {
        if (hits.length === 0) return
        e.preventDefault()
        setActiveIndex((prev) => (prev + 1) % hits.length)
        return
      }
      if (e.key === 'ArrowUp') {
        if (hits.length === 0) return
        e.preventDefault()
        setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length)
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        const targetHit = hits[activeIndex] ?? hits[0]
        if (targetHit && result?.query === trimmedQuery) {
          void handleSelectHit(targetHit)
        } else {
          recordHistory(trimmedQuery)
          if (debounceRef.current !== null) {
            window.clearTimeout(debounceRef.current)
            debounceRef.current = null
          }
          void executeSearch(trimmedQuery)
        }
      }
    },
    [
      trimmedQuery,
      recentQueries,
      activeHistoryIndex,
      handleApplyHistory,
      hits,
      activeIndex,
      result?.query,
      handleSelectHit,
      recordHistory,
      executeSearch,
      closeModal
    ]
  )

  const currentProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  )
  const engineBadge = useMemo(
    () => resolveSearchEngineBadge(result, indexStatus),
    [result, indexStatus]
  )

  return (
    <ModalShell
      open={open}
      onClose={closeModal}
      ariaLabel="跨会话全局全文搜索"
      cardClassName="global-search-modal"
      initialFocusRef={inputRef}
    >
      <div className="global-search-header">
        <div className="global-search-input-wrap">
          <Search size={16} className="global-search-input-icon" />
          <input
            ref={inputRef}
            type="text"
            className="global-search-input"
            data-testid="global-search-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveHistoryIndex(-1)
            }}
            onKeyDown={handleInputKeyDown}
            placeholder='搜索所有会话正文… 支持多词 AND 与 "精确短语"'
            aria-label="跨会话全局搜索关键词"
            spellCheck={false}
          />
          {loading && <Loader2 size={14} className="global-search-spinner spin" />}
          {query && (
            <button
              type="button"
              className="icon-btn icon-btn-sm global-search-clear-btn"
              title="清空搜索词"
              aria-label="清空搜索词"
              onClick={() => {
                setQuery('')
                setResult(null)
                setError(null)
                inputRef.current?.focus()
              }}
            >
              <X size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            title="关闭 (Esc)"
            aria-label="关闭跨会话搜索弹窗"
            onClick={closeModal}
          >
            <X size={14} />
          </button>
        </div>

        <div className="global-search-filters">
          <div className="global-search-filter-group">
            <label className="global-search-select-wrap" title="按项目筛选">
              <FolderOpen size={12} />
              <select
                className="global-search-select"
                aria-label="按项目筛选"
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
              >
                <option value="">全部项目 ({projects.length})</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            {currentProject && (
              <button
                type="button"
                className={`global-search-chip ${projectFilter === currentProject.id ? 'is-active' : ''}`}
                title={`切换仅搜索当前项目：${currentProject.name}`}
                onClick={() =>
                  setProjectFilter((prev) => (prev === currentProject.id ? '' : currentProject.id))
                }
              >
                仅当前项目
              </button>
            )}
          </div>

          <div className="global-search-filter-group">
            <div className="global-search-engine-seg" role="group" aria-label="按引擎筛选">
              {(['all', 'agy', 'codex', 'workbuddy'] as const).map((eng) => (
                <button
                  key={eng}
                  type="button"
                  className={`global-search-seg-btn ${engineFilter === eng ? 'is-active' : ''}`}
                  onClick={() => setEngineFilter(eng)}
                >
                  {eng === 'all'
                    ? '全部'
                    : eng === 'agy'
                      ? 'Agy'
                      : eng === 'codex'
                        ? 'Codex'
                        : 'WorkBuddy'}
                </button>
              ))}
            </div>

            <label className="global-search-toggle">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => setIncludeArchived(e.target.checked)}
              />
              <span>含归档</span>
            </label>

            <label
              className="global-search-toggle"
              title="默认排除内部临时侧聊会话，勾选后纳入检索"
            >
              <input
                type="checkbox"
                checked={includeSideChats}
                onChange={(e) => setIncludeSideChats(e.target.checked)}
              />
              <span>含侧聊</span>
            </label>
          </div>
        </div>
      </div>

      <div className="global-search-body" ref={listRef}>
        {error && (
          <div className="global-search-error" role="alert">
            检索失败：{error}
          </div>
        )}

        {!trimmedQuery ? (
          <div className="global-search-history-pane">
            {recentQueries.length > 0 ? (
              <>
                <div className="global-search-section-head">
                  <span className="global-search-section-title">
                    <Clock size={12} />
                    <span>最近搜索（最多 10 条）</span>
                  </span>
                  <button
                    type="button"
                    className="global-search-clear-history"
                    onClick={clearHistory}
                  >
                    <Trash2 size={11} />
                    <span>清空历史</span>
                  </button>
                </div>
                <div className="global-search-history-list" role="listbox" aria-label="最近搜索历史">
                  {recentQueries.map((term, idx) => (
                    <div
                      key={term}
                      className={`global-search-history-row ${activeHistoryIndex === idx ? 'is-active' : ''}`}
                      role="option"
                      aria-selected={activeHistoryIndex === idx}
                    >
                      <button
                        type="button"
                        className="global-search-history-btn"
                        onClick={() => handleApplyHistory(term)}
                        onMouseEnter={() => setActiveHistoryIndex(idx)}
                      >
                        <Clock size={12} className="global-search-history-icon" />
                        <span className="global-search-history-text">{term}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm global-search-history-del"
                        title={`移除「${term}」`}
                        aria-label={`移除最近搜索 ${term}`}
                        onClick={() => removeHistoryItem(term)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="global-search-empty">
                <Sparkles size={20} className="global-search-empty-icon" />
                <div className="global-search-empty-title">跨会话全文检索</div>
                <div className="global-search-empty-sub">
                  输入关键词搜索全部会话正文、工具调用与思考记录；使用双引号 <code>&quot;exact phrase&quot;</code> 进行精确短语匹配。
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            {result && (
              <div className="global-search-meta-bar">
                <span>
                  {result.truncated
                    ? `显示前 ${result.hits.length} 条匹配（结果已截断，可补充关键词缩小范围）`
                    : `共 ${result.hits.length} 条匹配`}
                  {' · '}已扫描 {result.scannedSessions} 个会话
                  {result.cacheHits > 0 ? `（缓存命中 ${result.cacheHits}）` : ''}
                  {result.skippedCorruptSessions > 0
                    ? ` · 已跳过 ${result.skippedCorruptSessions} 个损坏记录`
                    : ''}
                  {` · ${result.durationMs}ms`}
                </span>
              </div>
            )}

            {hits.length > 0 ? (
              <div className="global-search-results" role="listbox" aria-label="跨会话搜索结果">
                {hits.map((hit, idx) => {
                  const isActive = idx === activeIndex
                  const fieldLabel = formatFieldLabel(hit.matchedField)
                  const segments = buildSearchSnippetSegments(
                    hit.snippet,
                    hit.matchRanges,
                    hit.matchStart,
                    hit.matchEnd
                  )
                  return (
                    <button
                      key={`${hit.sessionId}:${hit.messageId}:${hit.messageIndex}`}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-global-search-idx={idx}
                      className={`global-search-hit ${isActive ? 'is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => void handleSelectHit(hit)}
                    >
                      <div className="global-search-hit-head">
                        <span className="global-search-hit-project">{hit.projectName}</span>
                        <span className="global-search-hit-title">{hit.sessionTitle}</span>
                        <span className={`global-search-hit-engine engine-${hit.engine}`}>
                          {hit.engine.toUpperCase()}
                        </span>
                        <span className={`global-search-hit-role role-${hit.role}`}>
                          <MessageSquare size={10} />
                          {formatRoleLabel(hit.role)} #{hit.messageIndex + 1}
                        </span>
                        {fieldLabel && (
                          <span className="global-search-hit-field">{fieldLabel}</span>
                        )}
                        {hit.archived && (
                          <span className="global-search-hit-archived">
                            <Archive size={10} />
                            已归档
                          </span>
                        )}
                        <span className="global-search-hit-time">
                          {formatHitTimestamp(hit.timestamp)}
                        </span>
                      </div>
                      <div className="global-search-hit-snippet">
                        {segments.map((seg, segIdx) =>
                          seg.highlight ? (
                            <mark key={segIdx} className="global-search-mark">
                              {seg.text}
                            </mark>
                          ) : (
                            <React.Fragment key={segIdx}>{seg.text}</React.Fragment>
                          )
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : !loading ? (
              <div className="global-search-empty">
                <Search size={18} className="global-search-empty-icon" />
                <div className="global-search-empty-title">未找到匹配的历史消息</div>
                <div className="global-search-empty-sub">
                  尝试减少关键词、放宽项目/引擎筛选，或检查双引号精确短语拼写。
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="global-search-footer">
        {engineBadge && (
          <span
            className={`global-search-engine-badge is-${engineBadge.tone}`}
            data-testid="global-search-engine-badge"
            title={engineBadge.title}
          >
            <span className="global-search-engine-dot" aria-hidden="true" />
            <span>{engineBadge.label}</span>
          </span>
        )}
        <span className="global-search-kbd-hint">
          <kbd>↑</kbd> <kbd>↓</kbd> 选择
        </span>
        <span className="global-search-kbd-hint">
          <CornerDownLeft size={11} /> <kbd>Enter</kbd> 直跳轮次
        </span>
        <span className="global-search-kbd-hint">
          <kbd>Esc</kbd> 关闭
        </span>
      </div>
    </ModalShell>
  )
}
