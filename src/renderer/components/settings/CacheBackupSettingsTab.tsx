import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload
} from 'lucide-react'
import { formatBytes } from '@shared/runtimeGuards'
import type {
  BackupArchiveInfo,
  BackupRecordKind,
  BackupStatus,
  CacheStats,
  TtlCleanupResult
} from '@shared/types'
import { confirmAction } from '../../stores/dialogStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import {
  CACHE_CATEGORY_META,
  MAX_CACHE_MAX_DISK_GB,
  MAX_TTL_DAYS,
  MIN_CACHE_MAX_DISK_GB,
  MIN_TTL_DAYS,
  computeCacheBarSegments
} from '../../utils/settingsHelpers'
import { useSettingsDraft } from './SettingsDraftContext'

function formatBackupKindLabel(kind: BackupRecordKind): string {
  if (kind === 'pre-restore') return '还原前应急'
  if (kind === 'manual') return '手动备份'
  return '自动轮转'
}

function formatBackupTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return String(ts)
  }
}

export const CacheBackupSettingsTab: React.FC = () => {
  const {
    settings,
    sessions,
    settingsOpen,
    caps,
    isReadOnlyRemote,
    hostSessionKey,
    draft,
    setDraftField,
    ttlTmpCheck,
    ttlAcceptedCheck,
    ttlPendingCheck,
    ttlCkptCheck,
    ttlMaxDiskCheck,
    updateSettings,
    refreshWorkspace,
    syncSettingsFromCore,
    hydrateFromSettings,
    handleJumpPendingSession,
    setError,
    sectionClass,
    expandSectionSignal,
    consumeExpandSectionSignal,
    registerTabRefreshers
  } = useSettingsDraft()

  const {
    ttlTmpAndTrashDays,
    ttlAcceptedBaselinesDays,
    ttlPendingBaselinesDays,
    ttlCheckpointsAndHandoffDays,
    ttlMaxDiskGb
  } = draft

  // Local UI state for cache stats & TTL cleanup
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  const [cacheLoading, setCacheLoading] = useState(false)
  const [cacheError, setCacheError] = useState<string | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const [cleanupResult, setCleanupResult] = useState<TtlCleanupResult | null>(null)
  const [pendingWarningsOpen, setPendingWarningsOpen] = useState(true)

  // Local UI state for backup status, history & actions
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null)
  const [backupList, setBackupList] = useState<BackupArchiveInfo[]>([])
  const [backupLoading, setBackupLoading] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupNotice, setBackupNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [backupHistoryExpanded, setBackupHistoryExpanded] = useState(false)

  const mountedRef = useRef(true)
  const cacheStatsSeqRef = useRef(0)
  const backupSeqRef = useRef(0)
  const cleanupInFlightRef = useRef(false)
  const backupActionInFlightRef = useRef(false)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cacheStatsSeqRef.current += 1
      backupSeqRef.current += 1
    }
  }, [])

  // Expand Backup history when jumped via Settings Search (consume once so collapsing stays respected)
  useEffect(() => {
    if (expandSectionSignal?.sectionId === 'section-data-backup') {
      setBackupHistoryExpanded(true)
      consumeExpandSectionSignal('section-data-backup')
    }
  }, [expandSectionSignal, consumeExpandSectionSignal])

  // Invalidate in-flight requests and reset host-scoped cached results when switching host
  useEffect(() => {
    cacheStatsSeqRef.current += 1
    backupSeqRef.current += 1
    setCacheStats(null)
    setCacheError(null)
    setCacheLoading(false)
    setBackupStatus(null)
    setBackupList([])
    setBackupLoading(false)
  }, [hostSessionKey])

  const loadCacheStats = useCallback(async () => {
    const reqSeq = ++cacheStatsSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setCacheLoading(true)
    setCacheError(null)
    try {
      const stats = await transport.getCacheStats()
      if (
        !mountedRef.current ||
        reqSeq !== cacheStatsSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setCacheStats(stats)
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== cacheStatsSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setCacheError(err instanceof Error ? err.message : String(err))
    } finally {
      if (
        mountedRef.current &&
        reqSeq === cacheStatsSeqRef.current &&
        hostKey === hostSessionKeyRef.current
      ) {
        setCacheLoading(false)
      }
    }
  }, [])

  const loadBackupData = useCallback(async () => {
    const reqSeq = ++backupSeqRef.current
    const hostKey = hostSessionKeyRef.current
    if (isReadOnlyRemote) {
      setBackupStatus(null)
      setBackupList([])
      setBackupLoading(false)
      return
    }
    setBackupLoading(true)
    try {
      const [status, list] = await Promise.all([
        transport.getBackupStatus(),
        transport.listBackups()
      ])
      if (
        !mountedRef.current ||
        reqSeq !== backupSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setBackupStatus(status)
      setBackupList(list)
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== backupSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setBackupNotice({
        ok: false,
        text: `加载备份状态失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      if (
        mountedRef.current &&
        reqSeq === backupSeqRef.current &&
        hostKey === hostSessionKeyRef.current
      ) {
        setBackupLoading(false)
      }
    }
  }, [isReadOnlyRemote])

  useEffect(() => {
    registerTabRefreshers({ loadCacheStats, loadBackupData })
    return () => {
      registerTabRefreshers({ loadCacheStats: undefined, loadBackupData: undefined })
    }
  }, [registerTabRefreshers, loadCacheStats, loadBackupData])

  useEffect(() => {
    if (!settingsOpen) return
    void loadCacheStats()
    void loadBackupData()
  }, [settingsOpen, hostSessionKey, loadCacheStats, loadBackupData])

  const cacheBarSummary = useMemo(
    () => (cacheStats ? computeCacheBarSegments(cacheStats) : null),
    [cacheStats]
  )

  const handleCleanup = async (forceTmpAndTrash: boolean) => {
    if (isReadOnlyRemote || cleaning || cleanupInFlightRef.current) return
    cleanupInFlightRef.current = true
    try {
      if (forceTmpAndTrash) {
        const confirmed = await confirmAction({
          title: '立即清理所有非豁免 tmp / trash',
          message:
            '确定立即清空全部非 Pinned / 非免清理会话的临时文件（tmp）与软删回收区（trash）吗？',
          details: [
            '已清理的 trash 软删备份将不可再通过 Undo 恢复。',
            `当前有 ${cacheStats?.pinnedOrExemptCount ?? 0} 个 Pinned / 豁免会话会被安全跳过。`,
            'SQLite 中的 usage_records 永久 Token 账本不受任何影响（零改动）。'
          ],
          confirmLabel: '确认立即清理',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
      }

      setCleaning(true)
      setError(null)
      const res = await transport.runTtlCleanup({ forceTmpAndTrash })
      if (!mountedRef.current) return
      setCleanupResult(res)
      setPendingWarningsOpen(true)
      const nextStats = await transport.getCacheStats()
      if (mountedRef.current) {
        setCacheStats(nextStats)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      cleanupInFlightRef.current = false
      if (mountedRef.current) {
        setCleaning(false)
      }
    }
  }

  const handleUpdateBackupPolicy = useCallback(
    async (patch: Partial<{ autoEnabled: boolean; keepCount: number; intervalHours: number }>) => {
      if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
      backupActionInFlightRef.current = true
      setBackupBusy(true)
      setBackupNotice(null)
      try {
        const current = settings?.backup ?? { autoEnabled: true, keepCount: 7, intervalHours: 24 }
        await updateSettings({
          backup: {
            ...current,
            ...patch
          }
        })
        await loadBackupData()
      } catch (err) {
        if (!mountedRef.current) return
        setBackupNotice({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        backupActionInFlightRef.current = false
        if (mountedRef.current) {
          setBackupBusy(false)
        }
      }
    },
    [isReadOnlyRemote, backupBusy, settings?.backup, updateSettings, loadBackupData]
  )

  const handleCreateBackupNow = useCallback(async () => {
    if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
    backupActionInFlightRef.current = true
    setBackupBusy(true)
    setBackupNotice(null)
    try {
      const created = await transport.createBackupNow()
      await loadBackupData()
      if (!mountedRef.current) return
      setBackupNotice({
        ok: true,
        text: `已创建本地热备份：${created.fileName}（${formatBytes(created.sizeBytes)}）`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setBackupNotice({
        ok: false,
        text: `立即备份失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      backupActionInFlightRef.current = false
      if (mountedRef.current) {
        setBackupBusy(false)
      }
    }
  }, [isReadOnlyRemote, backupBusy, loadBackupData])

  const handleExportBackupArchive = useCallback(async () => {
    if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
    backupActionInFlightRef.current = true
    setBackupBusy(true)
    setBackupNotice(null)
    try {
      const res = await transport.exportBackupArchive()
      if (!mountedRef.current || res.canceled || !res.savedPath) {
        return
      }
      setBackupNotice({
        ok: true,
        text: `已导出脱敏归档（${formatBytes(res.sizeBytes)}）：${res.savedPath}`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setBackupNotice({
        ok: false,
        text: `导出备份包失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      backupActionInFlightRef.current = false
      if (mountedRef.current) {
        setBackupBusy(false)
      }
    }
  }, [isReadOnlyRemote, backupBusy])

  const handleRestoreBackup = useCallback(
    async (fileName?: string) => {
      if (isReadOnlyRemote || backupBusy || backupActionInFlightRef.current) return
      backupActionInFlightRef.current = true
      try {
        const confirmed = await confirmAction({
          title: fileName ? '确认从此历史备份还原数据？' : '确认从外部备份包还原数据？',
          message: fileName
            ? `即将使用「${fileName}」覆盖当前本地数据库与配置文件。`
            : '即将选择本地 .patchbay-backup.json.gz 归档文件并覆盖当前本地数据库与配置文件。',
          details: [
            '还原前将严格校验 gzip 结构、dbSha256、settingsSha256 与 SQLite PRAGMA quick_check。',
            '所有校验通过后，系统会先为当前运行库自动拍一份 pre-restore 应急备份再执行替换。',
            '为确保远端安全，备份包不包含也不导入已配对远端设备凭据，远端网关将保持关闭态。'
          ],
          confirmLabel: '确认安全还原',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return

        setBackupBusy(true)
        setBackupNotice(null)
        const res = await transport.restoreBackupArchive(fileName ? { fileName } : undefined)
        if (!mountedRef.current || res.canceled) return
        if (res.hotReloaded) {
          await Promise.all([refreshWorkspace(), syncSettingsFromCore(), loadCacheStats()])
          const latestSettings = useWorkspaceStore.getState().settings
          if (latestSettings && mountedRef.current) {
            hydrateFromSettings(latestSettings)
          }
        }
        await loadBackupData()
        if (!mountedRef.current) return
        setBackupNotice({
          ok: res.restored,
          text: res.message
        })
      } catch (err) {
        if (!mountedRef.current) return
        setBackupNotice({
          ok: false,
          text: `还原失败（当前数据未被修改）：${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        backupActionInFlightRef.current = false
        if (mountedRef.current) {
          setBackupBusy(false)
        }
      }
    },
    [
      isReadOnlyRemote,
      backupBusy,
      refreshWorkspace,
      syncSettingsFromCore,
      loadCacheStats,
      hydrateFromSettings,
      loadBackupData
    ]
  )

  if (!settings) return null

  return (
    <>
      <div className={sectionClass('section-cache-ttl')} data-settings-section="section-cache-ttl">
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">私有缓存占用与分级 TTL 清理</h3>
            <p className="settings-section-desc">
              所有临时附件、Diff 基线与软删回收区均隔离在 Patchbay 私有目录；Pinned 会话免清理，SQLite Token 账本永久保留。
            </p>
          </div>
          <button type="button" disabled={cacheLoading} onClick={() => void loadCacheStats()}>
            <RefreshCw size={12} className={cacheLoading ? 'spin' : undefined} />
            {cacheLoading ? '统计中...' : '刷新统计'}
          </button>
        </div>
        {cacheLoading && !cacheStats && (
          <div className="settings-card settings-cache-placeholder">
            <RefreshCw size={14} className="spin" />
            <span>正在扫描私有数据目录缓存占用…</span>
          </div>
        )}
        {cacheError && !cacheStats && (
          <div className="settings-inline-notice error" role="alert">
            <AlertTriangle size={14} />
            <span style={{ flex: 1 }}>加载缓存统计失败：{cacheError}</span>
            <button type="button" onClick={() => void loadCacheStats()}>
              重试
            </button>
          </div>
        )}
        {cacheError && cacheStats && (
          <div className="settings-inline-notice error" role="alert">
            <AlertTriangle size={13} />
            <span>刷新缓存统计失败：{cacheError}</span>
          </div>
        )}
        {cacheStats && cacheBarSummary && (
          <div className="settings-card">
            <div className="cache-summary-top">
              <div style={{ fontSize: 12, color: 'var(--text-1)', lineHeight: 1.6 }}>
                数据目录：<code>{cacheStats.dataRoot}</code>
              </div>
              <div className="cache-capacity-metrics">
                <strong style={{ color: 'var(--text-0)' }}>
                  {formatBytes(cacheStats.totalBytes)}
                </strong>
                <span> / {formatBytes(cacheStats.maxDiskBytes)}</span>
                <span className={`badge ${cacheBarSummary.overLimit ? 'cache-over-badge' : ''}`}>
                  {cacheBarSummary.overLimit
                    ? '已超出上限（将触发 LRU 兜底）'
                    : `已用 ${cacheBarSummary.usedPctOfCap.toFixed(1)}%`}
                </span>
                <span className="badge">
                  免清理会话：{cacheStats.pinnedOrExemptCount} / {cacheStats.sessionCount}
                </span>
              </div>
            </div>

            {/* Segmented Capacity Bar */}
            <div
              className="cache-capacity-bar"
              role="img"
              aria-label={`缓存容量占用 ${cacheBarSummary.usedPctOfCap.toFixed(1)}%`}
            >
              {cacheBarSummary.segments.map((seg) =>
                seg.widthPct > 0 ? (
                  <div
                    key={seg.category}
                    className="cache-capacity-segment"
                    style={{
                      width: `${seg.widthPct}%`,
                      background: seg.colorVar
                    }}
                    title={`${seg.label}：${formatBytes(seg.bytes)}（${seg.fileCount} 个文件，占当前缓存 ${seg.shareOfUsedPct.toFixed(1)}%）`}
                  />
                ) : null
              )}
            </div>

            {/* Category Details with Chinese Labels & TTL Days */}
            <div className="cache-category-grid">
              {cacheBarSummary.segments.map((seg) => {
                const meta = CACHE_CATEGORY_META[seg.category]
                return (
                  <div key={seg.category} className="cache-category-card">
                    <div className="cache-category-head">
                      <span className="status-dot" style={{ background: seg.colorVar }} />
                      <strong>{meta.label}</strong>
                      <span className="cache-category-bytes">{formatBytes(seg.bytes)}</span>
                    </div>
                    <div className="cache-category-meta">
                      <span>{seg.fileCount} 个文件</span>
                      <span>·</span>
                      <span>{meta.formatTtl(settings.ttl)}</span>
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Editable Tiered TTL Retention & Disk Limit */}
            <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
              <div className="settings-ttl-editor">
                <div className="settings-ttl-editor-head">
                  <strong>分级清理保留期与容量上限</strong>
                  <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                    修改后点击底部「保存设置」生效
                  </span>
                </div>
                <div className="settings-ttl-grid">
                  <label className="settings-ttl-field">
                    <span>tmp / trash（天）</span>
                    <input
                      type="number"
                      min={MIN_TTL_DAYS}
                      max={MAX_TTL_DAYS}
                      className={!ttlTmpCheck.valid ? 'input-invalid' : undefined}
                      value={ttlTmpAndTrashDays}
                      onChange={(e) => setDraftField('ttlTmpAndTrashDays', e.target.value)}
                    />
                  </label>
                  <label className="settings-ttl-field">
                    <span>已接受基线（天）</span>
                    <input
                      type="number"
                      min={MIN_TTL_DAYS}
                      max={MAX_TTL_DAYS}
                      className={!ttlAcceptedCheck.valid ? 'input-invalid' : undefined}
                      value={ttlAcceptedBaselinesDays}
                      onChange={(e) => setDraftField('ttlAcceptedBaselinesDays', e.target.value)}
                    />
                  </label>
                  <label className="settings-ttl-field">
                    <span>未决基线（天）</span>
                    <input
                      type="number"
                      min={MIN_TTL_DAYS}
                      max={MAX_TTL_DAYS}
                      className={!ttlPendingCheck.valid ? 'input-invalid' : undefined}
                      value={ttlPendingBaselinesDays}
                      onChange={(e) => setDraftField('ttlPendingBaselinesDays', e.target.value)}
                    />
                  </label>
                  <label className="settings-ttl-field">
                    <span>压缩 / 交接（天）</span>
                    <input
                      type="number"
                      min={MIN_TTL_DAYS}
                      max={MAX_TTL_DAYS}
                      className={!ttlCkptCheck.valid ? 'input-invalid' : undefined}
                      value={ttlCheckpointsAndHandoffDays}
                      onChange={(e) =>
                        setDraftField('ttlCheckpointsAndHandoffDays', e.target.value)
                      }
                    />
                  </label>
                  <label className="settings-ttl-field">
                    <span>磁盘总上限（GB）</span>
                    <input
                      type="number"
                      min={MIN_CACHE_MAX_DISK_GB}
                      max={MAX_CACHE_MAX_DISK_GB}
                      step={0.5}
                      className={!ttlMaxDiskCheck.valid ? 'input-invalid' : undefined}
                      value={ttlMaxDiskGb}
                      onChange={(e) => setDraftField('ttlMaxDiskGb', e.target.value)}
                    />
                  </label>
                </div>
                {(!ttlTmpCheck.valid ||
                  !ttlAcceptedCheck.valid ||
                  !ttlPendingCheck.valid ||
                  !ttlCkptCheck.valid ||
                  !ttlMaxDiskCheck.valid) && (
                  <div className="settings-field-error">
                    {ttlTmpCheck.error ??
                      ttlAcceptedCheck.error ??
                      ttlPendingCheck.error ??
                      ttlCkptCheck.error ??
                      ttlMaxDiskCheck.error}
                  </div>
                )}
              </div>
            </fieldset>

            <div className="cache-ledger-guard">
              <ShieldCheck size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
              <span>
                永久账本保护：<code>patchbay.db</code> 中的 <code>usage_records</code> Token
                消耗记录永不随缓存 GC 或手动清理删除。
              </span>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                disabled={isReadOnlyRemote || cleaning}
                title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                onClick={() => void handleCleanup(false)}
              >
                <RefreshCw size={12} className={cleaning ? 'spin' : undefined} />
                {cleaning ? '清理中...' : '按 TTL 规则清理过期缓存'}
              </button>
              <button
                type="button"
                className="danger"
                disabled={isReadOnlyRemote || cleaning}
                title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                onClick={() => void handleCleanup(true)}
              >
                {cleaning ? '清理中...' : '立即清理所有非豁免 tmp / trash'}
              </button>
            </div>

            {cleanupResult && (
              <div className="cache-cleanup-result">
                <div className="cache-cleanup-summary">
                  <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                  <span>
                    已清理 <strong>{cleanupResult.removedFiles}</strong> 个文件，释放{' '}
                    <strong>{formatBytes(cleanupResult.freedBytes)}</strong>
                    {cleanupResult.lruEvictedBytes > 0
                      ? `（其中触发 ${formatBytes(cacheStats.maxDiskBytes)} LRU 兜底回收 ${formatBytes(cleanupResult.lruEvictedBytes)}）`
                      : '（未触发 LRU 兜底回收）'}
                    ；跳过 {cleanupResult.skippedSessions} 个 Pinned/豁免会话，
                    <code>usage_records</code> 永久账本零改动。
                  </span>
                </div>

                {cleanupResult.pendingBaselineWarnings.length > 0 && (
                  <div className="cache-pending-warnings">
                    <button
                      type="button"
                      className="ghost cache-pending-toggle"
                      onClick={() => setPendingWarningsOpen((v) => !v)}
                    >
                      {pendingWarningsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <AlertTriangle size={13} style={{ color: 'var(--amber)' }} />
                      <span>
                        有 {cleanupResult.pendingBaselineWarnings.length}{' '}
                        个会话存在即将到期的未决 Diff 基线（待审阅）
                      </span>
                    </button>
                    {pendingWarningsOpen && (
                      <div className="cache-pending-list">
                        {cleanupResult.pendingBaselineWarnings.map((w) => {
                          const sessionExists = sessions.some((s) => s.id === w.sessionId)
                          return (
                            <div key={w.sessionId} className="cache-pending-row">
                              <strong className="ellipsis">{w.title}</strong>
                              <code>{w.sessionId.slice(0, 8)}</code>
                              <span className="badge">已滞留 {Math.floor(w.ageDays)} 天</span>
                              <button
                                type="button"
                                className="ghost"
                                style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 7px' }}
                                disabled={!sessionExists}
                                title={
                                  sessionExists
                                    ? '关闭设置并跳转至该会话右侧工作台审阅 Diff'
                                    : '该会话已被删除'
                                }
                                onClick={() => void handleJumpPendingSession(w.sessionId)}
                              >
                                {sessionExists ? '前往审阅' : '会话已删'}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Local Data Backup, SQLite Integrity Self-Check & Safe Restore (P7.6) */}
      <div
        className={sectionClass('section-data-backup')}
        data-settings-section="section-data-backup"
        style={{ marginTop: 18 }}
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">数据备份与恢复</h3>
            <p className="settings-section-desc">
              启动与空闲期自动轮转热备至私有 <code>backups/</code> 目录；导出归档自动剥离远端配对凭据并附带 SHA256 校验，还原前强制留存 <code>pre-restore</code> 应急快照。
            </p>
          </div>
          <button
            type="button"
            disabled={isReadOnlyRemote || backupLoading || backupBusy}
            title={
              isReadOnlyRemote
                ? caps.hostSettingsReason ?? '仅本机主机可执行备份管理'
                : undefined
            }
            onClick={() => void loadBackupData()}
          >
            <RefreshCw size={12} className={backupLoading ? 'spin' : undefined} />
            {backupLoading ? '自检中...' : '重新自检'}
          </button>
        </div>

        {isReadOnlyRemote ? (
          <div className="settings-card">
            <div className="settings-inline-notice warn">
              <AlertTriangle size={14} />
              <span>
                当前为远程连接模式：本地 SQLite 完整性自检、数据备份导出与安全还原仅支持在主机桌面端直接操作，已禁止远端调用。
              </span>
            </div>
          </div>
        ) : (
          <div className="settings-card backup-manage-card">
            {/* SQLite Integrity Status & Summary */}
            <div className="backup-status-row">
              <div className="backup-integrity-pill-group">
                <span
                  className={`badge ${
                    backupStatus?.integrity.ok === false
                      ? 'backup-integrity-bad'
                      : 'backup-integrity-ok'
                  }`}
                >
                  <Database size={11} />
                  {backupLoading && !backupStatus
                    ? 'SQLite 完整性检测中...'
                    : backupStatus?.integrity.ok === false
                      ? 'SQLite 完整性异常 (quick_check 失败)'
                      : 'SQLite 完整性正常 (PRAGMA quick_check: ok)'}
                </span>
                {backupStatus && (
                  <span className="badge">
                    历史备份：{backupStatus.backupCount} 份 · {formatBytes(backupStatus.totalBytes)}
                  </span>
                )}
              </div>
              {backupStatus && (
                <div className="backup-dir-line">
                  <span>备份目录：</span>
                  <code>{backupStatus.backupsDir}</code>
                </div>
              )}
              {backupStatus?.integrity.ok === false && (
                <div className="settings-inline-notice error" role="alert">
                  <AlertTriangle size={13} />
                  <span>完整性检查详情：{backupStatus.integrity.details.join('；')}</span>
                </div>
              )}
            </div>

            {/* Auto-Rotation Policy Controls */}
            <div className="backup-policy-row">
              <label className="settings-checkbox-label">
                <input
                  type="checkbox"
                  checked={settings.backup?.autoEnabled ?? true}
                  disabled={backupBusy}
                  onChange={(e) =>
                    void handleUpdateBackupPolicy({ autoEnabled: e.target.checked })
                  }
                />
                <span>启用自动轮转备份</span>
              </label>
              <div className="backup-policy-selects">
                <label className="backup-inline-field">
                  <span>轮转间隔</span>
                  <select
                    value={String(settings.backup?.intervalHours ?? 24)}
                    disabled={backupBusy || !(settings.backup?.autoEnabled ?? true)}
                    onChange={(e) =>
                      void handleUpdateBackupPolicy({
                        intervalHours: Number.parseInt(e.target.value, 10) || 24
                      })
                    }
                  >
                    <option value="6">每 6 小时</option>
                    <option value="12">每 12 小时</option>
                    <option value="24">每 24 小时（推荐）</option>
                    <option value="72">每 3 天</option>
                    <option value="168">每 7 天</option>
                  </select>
                </label>
                <label className="backup-inline-field">
                  <span>保留份数</span>
                  <select
                    value={String(settings.backup?.keepCount ?? 7)}
                    disabled={backupBusy || !(settings.backup?.autoEnabled ?? true)}
                    onChange={(e) =>
                      void handleUpdateBackupPolicy({
                        keepCount: Number.parseInt(e.target.value, 10) || 7
                      })
                    }
                  >
                    <option value="3">最近 3 份</option>
                    <option value="5">最近 5 份</option>
                    <option value="7">最近 7 份（推荐）</option>
                    <option value="14">最近 14 份</option>
                    <option value="30">最近 30 份</option>
                  </select>
                </label>
              </div>
            </div>

            {/* Primary Backup / Export / Restore Actions */}
            <div className="backup-actions-row">
              <button
                type="button"
                className="primary"
                disabled={backupBusy}
                onClick={() => void handleCreateBackupNow()}
              >
                <Archive size={13} />
                {backupBusy ? '处理中...' : '立即备份'}
              </button>
              <button
                type="button"
                disabled={backupBusy}
                onClick={() => void handleExportBackupArchive()}
              >
                <Download size={13} />
                导出备份包
              </button>
              <button
                type="button"
                className="danger"
                disabled={backupBusy}
                onClick={() => void handleRestoreBackup()}
              >
                <Upload size={13} />
                从文件还原
              </button>
            </div>

            {backupNotice && (
              <div
                className={`settings-inline-notice ${backupNotice.ok ? 'ok' : 'error'}`}
                role={backupNotice.ok ? 'status' : 'alert'}
              >
                {backupNotice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                <span>{backupNotice.text}</span>
              </div>
            )}

            {/* Rotating History List (Collapsible) */}
            <div className="backup-history-section">
              <div className="backup-history-head">
                <button
                  type="button"
                  className="ghost settings-collapsible-inline-btn"
                  aria-expanded={backupHistoryExpanded}
                  onClick={() => setBackupHistoryExpanded((v) => !v)}
                >
                  {backupHistoryExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <strong>历史备份列表</strong>
                  <span className="badge">{backupList.length} 份</span>
                </button>
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  单文件脱敏归档（<code>.patchbay-backup.json.gz</code>）
                </span>
              </div>
              {backupHistoryExpanded &&
                (backupList.length === 0 ? (
                  <div className="backup-history-empty">
                    暂无本地备份副本。点击上方「立即备份」即可拍下当前数据库与配置快照。
                  </div>
                ) : (
                  <div className="backup-history-list">
                    {backupList.map((item) => (
                      <div key={item.fileName} className="backup-history-row">
                        <span className={`badge backup-kind-${item.kind}`}>
                          {formatBackupKindLabel(item.kind)}
                        </span>
                        <div className="backup-history-meta">
                          <span className="backup-history-time">
                            {formatBackupTime(item.createdAt)}
                          </span>
                          <code className="backup-history-file ellipsis" title={item.fileName}>
                            {item.fileName}
                          </code>
                        </div>
                        <span className="backup-history-size">{formatBytes(item.sizeBytes)}</span>
                        <button
                          type="button"
                          className="ghost backup-restore-row-btn"
                          disabled={backupBusy}
                          title="校验并还原到此历史备份（还原前自动拍 pre-restore 应急备份）"
                          onClick={() => void handleRestoreBackup(item.fileName)}
                        >
                          <RotateCcw size={12} />
                          一键恢复
                        </button>
                      </div>
                    ))}
                  </div>
                ))}
            </div>
          </div>
        )}
      </div>
    </>
  )
}
