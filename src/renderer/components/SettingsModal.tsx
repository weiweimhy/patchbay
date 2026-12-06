import React, { useEffect, useState } from 'react'
import {
  BarChart3,
  Check,
  Gauge,
  HardDrive,
  Play,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  X
} from 'lucide-react'
import type {
  CacheStats,
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeResult,
  TtlCleanupResult
} from '@shared/types'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore, type SettingsTabId } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  PRESET_DEFAULT_ARGS,
  formatArgsTemplateLines,
  parseArgsTemplateLines
} from '../utils/externalIdeHelpers'
import { RemoteGatewaySettings } from './RemoteGatewaySettings'
import { UsageAnalyticsContent } from './UsageReportModal'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

const SETTINGS_NAV: Array<{
  id: SettingsTabId
  label: string
  hint: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
}> = [
  { id: 'general', label: '环境与 IDE', hint: 'CLI 探针 · 外部 IDE · SVN', icon: SlidersHorizontal },
  { id: 'context', label: '上下文与压缩', hint: '双阈值自动压缩策略', icon: Gauge },
  { id: 'usage', label: '全局用量与配额', hint: '跨项目账本与配额窗口', icon: BarChart3 },
  { id: 'cache', label: '缓存与清理', hint: '私有目录与 TTL 治理', icon: HardDrive },
  { id: 'remote', label: '远程访问', hint: '本地安全网关与隧道', icon: Radio }
]

export const SettingsModal: React.FC = () => {
  const {
    settings,
    probe,
    settingsOpen,
    settingsTab,
    setSettingsOpen,
    setSettingsTab,
    setOnboardingOpen,
    updateSettings,
    refreshProbe
  } = useWorkspaceStore()
  const caps = useRemoteCapabilities()
  const isReadOnlyRemote = !caps.canModifyHostSettings

  const [svnPath, setSvnPath] = useState('')
  const [idePresets, setIdePresets] = useState<ExternalIdePresetInfo[]>([])
  const [idePreset, setIdePreset] = useState<ExternalIdePresetId>('vscode')
  const [ideExecutablePath, setIdeExecutablePath] = useState('')
  const [ideArgsText, setIdeArgsText] = useState('--goto\n{file}:{line}:{col}')
  const [ideTesting, setIdeTesting] = useState(false)
  const [ideTestResult, setIdeTestResult] = useState<OpenInExternalIdeResult | null>(null)
  const [compactEnabled, setCompactEnabled] = useState(true)
  const [maxTokens, setMaxTokens] = useState('512000')
  const [contextRatio, setContextRatio] = useState('70')
  const [overridesText, setOverridesText] = useState('{}')
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  const [cleanupResult, setCleanupResult] = useState<TtlCleanupResult | null>(null)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refreshIdePresets = async () => {
    try {
      const list = await transport.listExternalIdePresets()
      setIdePresets(list)
    } catch {
      // Ignore probe error in restricted test environments
    }
  }

  useEffect(() => {
    if (!settingsOpen || !settings) return
    setSvnPath(settings.svnPath ?? '')
    setIdePreset(settings.externalIde.preset)
    setIdeExecutablePath(settings.externalIde.executablePath ?? '')
    setIdeArgsText(formatArgsTemplateLines(settings.externalIde.argsTemplate))
    setIdeTestResult(null)
    setCompactEnabled(settings.autoCompact.enabled)
    setMaxTokens(settings.autoCompact.maxTokens ? String(settings.autoCompact.maxTokens) : '')
    setContextRatio(
      settings.autoCompact.contextRatio ? String(Math.round(settings.autoCompact.contextRatio * 100)) : ''
    )
    setOverridesText(JSON.stringify(settings.autoCompact.overrides, null, 2))
    void transport.getCacheStats().then(setCacheStats)
    void refreshIdePresets()
  }, [settingsOpen, settings])

  useEffect(() => {
    if (!settingsOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, setSettingsOpen])

  if (!settingsOpen || !settings) return null

  const currentPresetInfo = idePresets.find((p) => p.id === idePreset) ?? null
  const showSaveFooter = settingsTab === 'general' || settingsTab === 'context'

  const handlePresetChange = (nextPreset: ExternalIdePresetId) => {
    setIdePreset(nextPreset)
    setIdeTestResult(null)
    const info = idePresets.find((p) => p.id === nextPreset)
    const defaultArgs =
      info && info.defaultArgsTemplate.length > 0
        ? info.defaultArgsTemplate
        : PRESET_DEFAULT_ARGS[nextPreset]
    setIdeArgsText(formatArgsTemplateLines(defaultArgs))
  }

  const handleBrowseIdeExecutable = async () => {
    const picked = await transport.pickExecutable('选择外部 IDE 可执行文件 (.exe)')
    if (picked) {
      setIdeExecutablePath(picked)
      setIdeTestResult(null)
    }
  }

  const handleTestExternalIde = async () => {
    const parsedArgs = parseArgsTemplateLines(ideArgsText)
    if (parsedArgs.length === 0) {
      setIdeTestResult({
        launched: false,
        executablePath: ideExecutablePath.trim(),
        args: [],
        message: '参数模板不能为空（至少保留一行参数，如 --goto 与 {file}:{line}:{col}）'
      })
      return
    }
    setIdeTesting(true)
    setIdeTestResult(null)
    try {
      const res = await transport.testExternalIde({
        preset: idePreset,
        executablePath: ideExecutablePath.trim() || null,
        argsTemplate: parsedArgs
      })
      setIdeTestResult(res)
    } catch (err) {
      setIdeTestResult({
        launched: false,
        executablePath: ideExecutablePath.trim(),
        args: [],
        message: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setIdeTesting(false)
    }
  }

  const handleSave = async () => {
    setError(null)
    let parsedOverrides = settings.autoCompact.overrides
    try {
      parsedOverrides = JSON.parse(overridesText || '{}')
    } catch {
      setError('按引擎/模型覆盖配置 JSON 格式不正确')
      return
    }

    const parsedIdeArgs = parseArgsTemplateLines(ideArgsText)
    if (parsedIdeArgs.length === 0) {
      setError('外部 IDE 参数模板不能为空（每行一个参数）')
      return
    }

    const parsedMax = maxTokens.trim() ? Number.parseInt(maxTokens.trim(), 10) : null
    const parsedRatioPct = contextRatio.trim() ? Number.parseFloat(contextRatio.trim()) : null
    await updateSettings({
      svnPath: svnPath.trim() || null,
      externalIde: {
        preset: idePreset,
        executablePath: ideExecutablePath.trim() || null,
        argsTemplate: parsedIdeArgs
      },
      autoCompact: {
        enabled: compactEnabled,
        maxTokens: parsedMax && Number.isFinite(parsedMax) ? parsedMax : null,
        contextRatio:
          parsedRatioPct && Number.isFinite(parsedRatioPct)
            ? Math.min(1, Math.max(0.1, parsedRatioPct / 100))
            : null,
        overrides: parsedOverrides
      }
    })
    await refreshProbe()
    await refreshIdePresets()
    setSaveMessage('设置已保存并生效')
    setTimeout(() => setSaveMessage(null), 3000)
  }

  const handleBrowseSvn = async () => {
    const picked = await transport.pickExecutable('选择 svn.exe')
    if (picked) setSvnPath(picked)
  }

  const handleCleanup = async (forceTmpAndTrash: boolean) => {
    const res = await transport.runTtlCleanup({ forceTmpAndTrash })
    setCleanupResult(res)
    setCacheStats(await transport.getCacheStats())
  }

  return (
    <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
      <div
        className="modal-card settings-modal-card"
        role="dialog"
        aria-label="Patchbay 设置中心"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <SlidersHorizontal size={14} style={{ color: 'var(--accent)' }} />
            <strong>设置中心</strong>
          </div>
          <button
            type="button"
            className="icon-btn"
            title="关闭设置 (Esc)"
            onClick={() => setSettingsOpen(false)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="settings-shell">
          {/* Left Navigation Rail */}
          <nav className="settings-nav" aria-label="设置分类">
            {SETTINGS_NAV.map((item) => {
              const Icon = item.icon
              const isActive = settingsTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`settings-nav-item ${isActive ? 'active' : ''}`}
                  onClick={() => setSettingsTab(item.id)}
                >
                  <Icon size={15} strokeWidth={1.8} />
                  <span className="settings-nav-copy">
                    <span className="settings-nav-label">{item.label}</span>
                    <span className="settings-nav-hint">{item.hint}</span>
                  </span>
                </button>
              )
            })}
          </nav>

          {/* Right Scrollable Content */}
          <div className="settings-content">
            <div className="settings-content-scroll">
              {isReadOnlyRemote && (
                <div className="remote-host-banner info">
                  <span>
                    {caps.hostSettingsReason ??
                      '当前处于远程连接模式：仅可只读查看主机设置，所有修改、路径浏览与缓存清理须在主机端执行。'}
                  </span>
                </div>
              )}

              {/* Tab 1: General & Environment */}
              {settingsTab === 'general' && (
                <>
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">本地 CLI 健康探针</h3>
                      <p className="settings-section-desc">
                        检查 Antigravity、Codex、Git 与 SVN 本机可执行环境状态。
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        disabled={isReadOnlyRemote}
                        title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                        onClick={() => {
                          setSettingsOpen(false)
                          setOnboardingOpen(true)
                        }}
                      >
                        <Sparkles size={13} />
                        首启向导
                      </button>
                      <button type="button" onClick={() => void refreshProbe()}>
                        <RefreshCw size={13} />
                        重新探测
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    {probe &&
                      [probe.agy, probe.codex, probe.git, probe.svn].map((item) => (
                        <div
                          key={item.name}
                          style={{
                            padding: 10,
                            borderRadius: 8,
                            border: '1px solid var(--border)',
                            background: 'var(--bg-0)'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                            <span
                              className="status-dot"
                              style={{ background: item.available ? 'var(--green)' : 'var(--amber)' }}
                            />
                            <strong>{item.name.toUpperCase()}</strong>
                            {item.version && <span className="badge">{item.version}</span>}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{item.message}</div>
                        </div>
                      ))}
                  </div>

                  <div className="settings-divider" />

                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">外部 IDE 一键精准定位</h3>
                      <p className="settings-section-desc">
                        右键文件、行号或 Diff Hunk 时按数组参数安全唤起外部编辑器（严禁 Shell 拼接）。
                      </p>
                    </div>
                    <button type="button" onClick={() => void refreshIdePresets()}>
                      <RefreshCw size={13} />
                      重新探测
                    </button>
                  </div>

                  <div className="ide-settings-box">
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <label style={{ fontSize: 12, color: 'var(--text-1)' }}>IDE 预设：</label>
                      <select
                        value={idePreset}
                        onChange={(e) => handlePresetChange(e.target.value as ExternalIdePresetId)}
                        style={{ minWidth: 180 }}
                      >
                        <option value="vscode">VS Code</option>
                        <option value="antigravity">Antigravity IDE</option>
                        <option value="rider">JetBrains Rider</option>
                        <option value="custom">自定义外部 IDE</option>
                      </select>
                      {currentPresetInfo && idePreset !== 'custom' && (
                        <span className="badge" title={currentPresetInfo.detectedPath ?? '未探测到'}>
                          <span
                            className="status-dot"
                            style={{
                              background: currentPresetInfo.available ? 'var(--green)' : 'var(--amber)'
                            }}
                          />
                          {currentPresetInfo.available ? '已自动探测' : '未探测到（可手动指定）'}
                        </span>
                      )}
                      <button
                        type="button"
                        style={{ marginLeft: 'auto' }}
                        disabled={ideTesting || !caps.canOpenExternalIde}
                        title={caps.canOpenExternalIde ? undefined : caps.externalIdeReason ?? undefined}
                        onClick={() => void handleTestExternalIde()}
                      >
                        <Play size={12} />
                        {ideTesting ? '唤起测试中...' : '测试唤起'}
                      </button>
                    </div>

                    {idePresets.length > 0 && (
                      <div className="ide-preset-chips">
                        {idePresets
                          .filter((p) => p.id !== 'custom')
                          .map((p) => (
                            <div
                              key={p.id}
                              className={`ide-preset-chip ${idePreset === p.id ? 'selected' : ''}`}
                              title={p.detectedPath ?? '未在本机自动探测到可执行文件'}
                              onClick={() => handlePresetChange(p.id)}
                            >
                              <span
                                className="status-dot"
                                style={{ background: p.available ? 'var(--green)' : 'var(--text-2)' }}
                              />
                              <strong>{p.label}</strong>
                              <span className="ellipsis" style={{ fontSize: 11, color: 'var(--text-2)' }}>
                                {p.detectedPath ?? '未检测到'}
                              </span>
                            </div>
                          ))}
                      </div>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                        可执行文件路径（<code>.exe</code>，留空时按当前预设自动探测）：
                      </span>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <input
                          style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                          placeholder={
                            currentPresetInfo?.detectedPath
                              ? `留空自动使用：${currentPresetInfo.detectedPath}`
                              : '例如 C:\\Users\\...\\Code.exe 或 rider64.exe'
                          }
                          value={ideExecutablePath}
                          onChange={(e) => {
                            setIdeExecutablePath(e.target.value)
                            setIdeTestResult(null)
                          }}
                        />
                        <button
                          type="button"
                          disabled={isReadOnlyRemote}
                          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                          onClick={() => void handleBrowseIdeExecutable()}
                        >
                          浏览...
                        </button>
                        {ideExecutablePath && (
                          <button
                            type="button"
                            onClick={() => {
                              setIdeExecutablePath('')
                              setIdeTestResult(null)
                            }}
                          >
                            自动探测
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          命令行参数数组模板（<strong>每行一个参数</strong>，支持{' '}
                          <code>{'{file}'}</code> <code>{'{line}'}</code> <code>{'{col}'}</code>{' '}
                          <code>{'{project}'}</code>）：
                        </span>
                        {currentPresetInfo && (
                          <button
                            type="button"
                            className="ghost"
                            style={{ fontSize: 11 }}
                            onClick={() =>
                              setIdeArgsText(formatArgsTemplateLines(currentPresetInfo.defaultArgsTemplate))
                            }
                          >
                            恢复默认参数
                          </button>
                        )}
                      </div>
                      <textarea
                        rows={3}
                        style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        value={ideArgsText}
                        onChange={(e) => {
                          setIdeArgsText(e.target.value)
                          setIdeTestResult(null)
                        }}
                      />
                      <div style={{ fontSize: 11, color: 'var(--text-2)', fontFamily: 'var(--mono)' }}>
                        argv 预览：{JSON.stringify(parseArgsTemplateLines(ideArgsText))}
                      </div>
                    </div>

                    {ideTestResult && (
                      <div className={`ide-test-result ${ideTestResult.launched ? 'ok' : 'error'}`}>
                        <div>
                          {ideTestResult.launched ? '✓ ' : '✗ '}
                          {ideTestResult.message ||
                            (ideTestResult.launched ? '已成功唤起外部 IDE' : '唤起失败')}
                        </div>
                        {ideTestResult.executablePath && (
                          <div style={{ fontFamily: 'var(--mono)', fontSize: 11, opacity: 0.9 }}>
                            可执行文件：{ideTestResult.executablePath}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="settings-divider" />

                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">SVN 可执行文件路径</h3>
                      <p className="settings-section-desc">
                        当 Windows 未将 <code>svn.exe</code> 加入 PATH 时可在此手动指定。
                      </p>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                      placeholder="例如 C:\Program Files\TortoiseSVN\bin\svn.exe（留空走 PATH）"
                      value={svnPath}
                      onChange={(e) => setSvnPath(e.target.value)}
                    />
                    <button
                      type="button"
                      disabled={isReadOnlyRemote}
                      title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                      onClick={() => void handleBrowseSvn()}
                    >
                      浏览...
                    </button>
                  </div>
                </>
              )}

              {/* Tab 2: Global Context Policy & Dual-Threshold Auto-Compact */}
              {settingsTab === 'context' && (
                <>
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">全局上下文压缩策略</h3>
                      <p className="settings-section-desc">
                        配置双阈值自动压缩（仅在 Turn 结束安全边界触发）；每个会话的实时上下文占比与一键压缩可在输入框直接查看与操作。
                      </p>
                    </div>
                  </div>

                  <div className="settings-card">
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={compactEnabled}
                        onChange={(e) => setCompactEnabled(e.target.checked)}
                      />
                      <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                        启用自动上下文压缩（自动落盘 <code>checkpoints/ckpt-NNN.md</code> 并释放上下文窗口）
                      </span>
                    </label>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          绝对 Token 上限（默认 512000，留空禁用）
                        </span>
                        <input
                          value={maxTokens}
                          onChange={(e) => setMaxTokens(e.target.value)}
                          placeholder="512000"
                          style={{ fontFamily: 'var(--mono)' }}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                          窗口比例上限 %（默认 70，留空禁用）
                        </span>
                        <input
                          value={contextRatio}
                          onChange={(e) => setContextRatio(e.target.value)}
                          placeholder="70"
                          style={{ fontFamily: 'var(--mono)' }}
                        />
                      </label>
                    </div>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                        按引擎 / 模型覆写（JSON，如{' '}
                        <code>{`{"codex": {"contextRatio": 0.75}}`}</code>）
                      </span>
                      <textarea
                        rows={4}
                        style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        value={overridesText}
                        onChange={(e) => setOverridesText(e.target.value)}
                      />
                    </label>
                  </div>
                </>
              )}

              {/* Tab 3: Global Usage Analytics & Engine Quotas (Moved from Top-Right into Settings) */}
              {settingsTab === 'usage' && <UsageAnalyticsContent active={settingsOpen} embedded />}

              {/* Tab 4: Cache & Tiered TTL Cleanup */}
              {settingsTab === 'cache' && (
                <>
                  <div className="settings-section-head">
                    <div>
                      <h3 className="settings-section-title">私有缓存占用与分级 TTL 清理</h3>
                      <p className="settings-section-desc">
                        所有临时附件、Diff 基线与软删回收区均隔离在 Patchbay 私有目录；Pinned 会话免清理，SQLite Token 账本永久保留。
                      </p>
                    </div>
                  </div>
                  {cacheStats && (
                    <div className="settings-card">
                      <div style={{ fontSize: 12, color: 'var(--text-1)', lineHeight: 1.6 }}>
                        数据目录：<code>{cacheStats.dataRoot}</code> · 总计{' '}
                        <strong style={{ color: 'var(--text-0)' }}>{formatBytes(cacheStats.totalBytes)}</strong> /{' '}
                        {formatBytes(cacheStats.maxDiskBytes)} · 免清理会话 {cacheStats.pinnedOrExemptCount} 个
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {cacheStats.categories.map((c) => (
                          <span key={c.category} className="badge">
                            {c.category}: {formatBytes(c.bytes)} ({c.fileCount})
                          </span>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={isReadOnlyRemote}
                          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                          onClick={() => void handleCleanup(false)}
                        >
                          按 TTL 规则清理过期缓存
                        </button>
                        <button
                          type="button"
                          className="danger"
                          disabled={isReadOnlyRemote}
                          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                          onClick={() => void handleCleanup(true)}
                        >
                          立即清理所有非豁免 tmp / trash
                        </button>
                      </div>
                      {cleanupResult && (
                        <div style={{ fontSize: 12, color: '#86efac' }}>
                          已清理 {cleanupResult.removedFiles} 个文件，释放{' '}
                          {formatBytes(cleanupResult.freedBytes)}（跳过 {cleanupResult.skippedSessions}{' '}
                          个 Pinned/豁免会话，usage_records 零改动）
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Tab 5: Remote Access Gateway & Zero-Trust Tunnel Wizard */}
              {settingsTab === 'remote' && <RemoteGatewaySettings />}
            </div>

            {showSaveFooter && (
              <div className="settings-footer">
                <div className="settings-footer-status">
                  {error && <span style={{ color: '#fca5a5', fontSize: 12 }}>{error}</span>}
                  {saveMessage && (
                    <span style={{ color: '#86efac', fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Check size={13} />
                      {saveMessage}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" onClick={() => setSettingsOpen(false)}>
                    {isReadOnlyRemote ? '关闭' : '取消'}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={isReadOnlyRemote}
                    title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                    onClick={() => void handleSave()}
                  >
                    保存设置
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
