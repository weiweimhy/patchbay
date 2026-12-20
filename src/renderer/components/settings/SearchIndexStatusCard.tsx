import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  RefreshCw,
  RotateCcw,
  ShieldCheck
} from 'lucide-react'
import { formatBytes } from '@shared/runtimeGuards'
import type { RebuildSearchIndexResult, SessionSearchIndexStatus } from '@shared/types'
import { transport } from '../../transport/ElectronIpcTransport'

export interface SearchIndexStatusCardProps {
  settingsOpen: boolean
  isReadOnlyRemote: boolean
  hostSessionKey: string
  disabledReason?: string | null
  initialStatus?: SessionSearchIndexStatus | null
  onRebuilt?: () => void
}

function formatIndexStateMeta(status: SessionSearchIndexStatus | null): {
  label: string
  tone: 'ok' | 'indexing' | 'warn' | 'muted'
} {
  if (!status) return { label: '读取中…', tone: 'muted' }
  if (status.rebuilding || status.state === 'indexing') {
    return { label: '建索引中', tone: 'indexing' }
  }
  if (status.state === 'ready') {
    return { label: 'FTS5 就绪', tone: 'ok' }
  }
  if (status.state === 'degraded-memory') {
    return { label: '内存降级', tone: 'warn' }
  }
  return { label: '未启用', tone: 'muted' }
}

export const SearchIndexStatusCard: React.FC<SearchIndexStatusCardProps> = ({
  settingsOpen,
  isReadOnlyRemote,
  hostSessionKey,
  disabledReason,
  initialStatus = null,
  onRebuilt
}) => {
  const [status, setStatus] = useState<SessionSearchIndexStatus | null>(initialStatus)
  const [loading, setLoading] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const rebuildInFlightRef = useRef(false)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    reqSeqRef.current += 1
    setStatus(initialStatus)
    setNotice(null)
    setLoading(false)
    setRebuilding(false)
  }, [hostSessionKey, initialStatus])

  const loadStatus = useCallback(async () => {
    const reqSeq = ++reqSeqRef.current
    const hostKey = hostSessionKeyRef.current
    if (isReadOnlyRemote) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const next = await transport.getSearchIndexStatus()
      if (
        !mountedRef.current ||
        reqSeq !== reqSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setStatus(next)
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== reqSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setNotice({
        ok: false,
        text: `读取索引状态失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      if (
        mountedRef.current &&
        reqSeq === reqSeqRef.current &&
        hostKey === hostSessionKeyRef.current
      ) {
        setLoading(false)
      }
    }
  }, [isReadOnlyRemote])

  useEffect(() => {
    if (!settingsOpen || isReadOnlyRemote || initialStatus) return
    void loadStatus()
  }, [settingsOpen, isReadOnlyRemote, initialStatus, hostSessionKey, loadStatus])

  const handleRebuild = useCallback(async () => {
    if (isReadOnlyRemote || rebuilding || rebuildInFlightRef.current) return
    rebuildInFlightRef.current = true
    setRebuilding(true)
    setNotice(null)
    try {
      const res: RebuildSearchIndexResult = await transport.rebuildSearchIndex()
      if (!mountedRef.current) return
      setStatus(res.status)
      if (res.ok) {
        setNotice({
          ok: true,
          text: `全文索引重建完成：已索引 ${res.indexedSessions} 个会话 / ${res.indexedMessages} 条消息（耗时 ${res.durationMs}ms${
            res.removedOrphanSessions > 0 ? `，清理孤儿 ${res.removedOrphanSessions} 项` : ''
          }）。`
        })
        onRebuilt?.()
      } else {
        setNotice({
          ok: false,
          text: `索引重建未完成：${res.error ?? '已降级为内存搜索'}`
        })
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice({
          ok: false,
          text: `重建全文索引失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    } finally {
      rebuildInFlightRef.current = false
      if (mountedRef.current) {
        setRebuilding(false)
      }
    }
  }, [isReadOnlyRemote, rebuilding, onRebuilt])

  const stateMeta = formatIndexStateMeta(status)
  const remoteReason = disabledReason ?? '远端只读模式不支持管理主机全文搜索索引'

  return (
    <div className="search-index-card" data-testid="search-index-status-card">
      <div className="settings-section-head">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Database size={14} aria-hidden="true" />
            <h3 className="settings-section-title">全文搜索持久化索引（SQLite FTS5）</h3>
            <span
              className={`search-index-pill is-${stateMeta.tone}`}
              data-testid="search-index-state-pill"
            >
              {stateMeta.label}
            </span>
          </div>
          <p className="settings-section-desc">
            独立可重建派生库 <code>search-index.db</code>（<code>trigram</code> + 短词混合查询），与主库{' '}
            <code>patchbay.db</code> 及 Token 账本物理隔离；损坏时自动删库重建并瞬时降级内存搜索。
          </p>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={isReadOnlyRemote || loading || rebuilding}
            title={isReadOnlyRemote ? remoteReason : '刷新 FTS5 索引统计'}
            onClick={() => void loadStatus()}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            刷新状态
          </button>
          <button
            type="button"
            data-testid="search-index-rebuild-btn"
            disabled={isReadOnlyRemote || rebuilding}
            title={
              isReadOnlyRemote
                ? remoteReason
                : '立即清空并全量重建独立 FTS5 索引库（不影响对话记录与 Token 账本）'
            }
            onClick={() => void handleRebuild()}
          >
            <RotateCcw size={13} className={rebuilding ? 'spin' : undefined} />
            {rebuilding ? '重建索引中…' : '立即重建索引'}
          </button>
        </div>
      </div>

      {isReadOnlyRemote ? (
        <div className="doctor-remote-readonly-hint" data-testid="search-index-remote-readonly">
          <ShieldCheck size={14} style={{ flexShrink: 0 }} />
          <span>{remoteReason}</span>
        </div>
      ) : status ? (
        <>
          <div className="search-index-metrics">
            <div className="search-index-metric">
              <span className="search-index-metric-label">已索引会话</span>
              <strong className="search-index-metric-val">
                {status.indexedSessions} / {status.totalSessions}
                {status.pendingDirtySessions > 0 ? `（待同步 ${status.pendingDirtySessions}）` : ''}
              </strong>
            </div>
            <div className="search-index-metric">
              <span className="search-index-metric-label">已索引消息</span>
              <strong className="search-index-metric-val">
                {status.indexedMessages.toLocaleString()} 条
              </strong>
            </div>
            <div className="search-index-metric">
              <span className="search-index-metric-label">索引库体积</span>
              <strong className="search-index-metric-val">{formatBytes(status.dbSizeBytes)}</strong>
            </div>
            <div className="search-index-metric">
              <span className="search-index-metric-label">引擎与版本</span>
              <strong className="search-index-metric-val">
                {status.fts5Available
                  ? `SQLite ${status.sqliteVersion ?? 'FTS5'}`
                  : '内存降级模式'}
              </strong>
            </div>
          </div>

          {status.degradedReason && (
            <div
              className="settings-inline-notice error"
              data-testid="search-index-degraded-reason"
              role="alert"
            >
              <AlertTriangle size={13} />
              <span>
                索引已降级：{status.degradedReason}
                {status.corruptRecoveryCount > 0
                  ? `（累计自动自愈 ${status.corruptRecoveryCount} 次，可点击「立即重建索引」重试）`
                  : ''}
              </span>
            </div>
          )}
        </>
      ) : (
        <div className="doctor-empty-hint">
          {loading ? '正在读取 FTS5 全文索引状态…' : '暂无 FTS5 索引状态信息。'}
        </div>
      )}

      {notice && (
        <div
          className={`settings-inline-notice ${notice.ok ? 'ok' : 'error'}`}
          style={{ marginTop: 8 }}
          role={notice.ok ? 'status' : 'alert'}
        >
          {notice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
          <span>{notice.text}</span>
        </div>
      )}
    </div>
  )
}
