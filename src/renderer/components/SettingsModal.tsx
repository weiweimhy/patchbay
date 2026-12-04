import React, { useEffect, useState } from 'react'
import type { CacheStats, TtlCleanupResult } from '@shared/types'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export const SettingsModal: React.FC = () => {
  const { settings, probe, settingsOpen, setSettingsOpen, updateSettings, refreshProbe } =
    useWorkspaceStore()

  const [svnPath, setSvnPath] = useState('')
  const [compactEnabled, setCompactEnabled] = useState(true)
  const [maxTokens, setMaxTokens] = useState('512000')
  const [contextRatio, setContextRatio] = useState('70')
  const [overridesText, setOverridesText] = useState('{}')
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null)
  const [cleanupResult, setCleanupResult] = useState<TtlCleanupResult | null>(null)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!settingsOpen || !settings) return
    setSvnPath(settings.svnPath ?? '')
    setCompactEnabled(settings.autoCompact.enabled)
    setMaxTokens(settings.autoCompact.maxTokens ? String(settings.autoCompact.maxTokens) : '')
    setContextRatio(
      settings.autoCompact.contextRatio ? String(Math.round(settings.autoCompact.contextRatio * 100)) : ''
    )
    setOverridesText(JSON.stringify(settings.autoCompact.overrides, null, 2))
    void transport.getCacheStats().then(setCacheStats)
  }, [settingsOpen, settings])

  if (!settingsOpen || !settings) return null

  const handleSave = async () => {
    setError(null)
    let parsedOverrides = settings.autoCompact.overrides
    try {
      parsedOverrides = JSON.parse(overridesText || '{}')
    } catch {
      setError('按引擎/模型覆盖配置 JSON 格式不正确')
      return
    }

    const parsedMax = maxTokens.trim() ? Number.parseInt(maxTokens.trim(), 10) : null
    const parsedRatioPct = contextRatio.trim() ? Number.parseFloat(contextRatio.trim()) : null
    await updateSettings({
      svnPath: svnPath.trim() || null,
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
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <strong>Patchbay 设置中心</strong>
          <button onClick={() => setSettingsOpen(false)}>关闭</button>
        </div>

        <div className="modal-body">
          {/* 1. CLI Health Probe */}
          <div>
            <div className="section-title">
              <span>本地 CLI 健康探针</span>
              <button onClick={() => void refreshProbe()}>重新探测</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {probe &&
                [probe.agy, probe.codex, probe.git, probe.svn].map((item) => (
                  <div
                    key={item.name}
                    style={{
                      padding: 8,
                      borderRadius: 6,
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
          </div>

          {/* 2. SVN Executable Path */}
          <div>
            <div className="section-title">
              <span>SVN 可执行文件路径（Windows 缺失降级支持）</span>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                style={{ flex: 1 }}
                placeholder="例如 C:\Program Files\TortoiseSVN\bin\svn.exe（留空走 PATH）"
                value={svnPath}
                onChange={(e) => setSvnPath(e.target.value)}
              />
              <button onClick={() => void handleBrowseSvn()}>浏览...</button>
            </div>
          </div>

          {/* 3. Dual-Threshold Auto-Compact */}
          <div>
            <div className="section-title">
              <span>双阈值自动上下文压缩（仅在 Turn 结束安全边界触发）</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={compactEnabled}
                  onChange={(e) => setCompactEnabled(e.target.checked)}
                />
                启用自动压缩（自动落盘 <code>checkpoints/ckpt-NNN.md</code> 并调用底层压缩）
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                    绝对 Token 上限（默认 512000，留空禁用）
                  </span>
                  <input value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                    窗口比例上限 %（默认 70，留空禁用）
                  </span>
                  <input value={contextRatio} onChange={(e) => setContextRatio(e.target.value)} />
                </label>
              </div>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                  按引擎/模型覆写（JSON，如 <code>{`{"codex": {"contextRatio": 0.75}}`}</code>）
                </span>
                <textarea
                  rows={3}
                  style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                  value={overridesText}
                  onChange={(e) => setOverridesText(e.target.value)}
                />
              </label>
            </div>
          </div>

          {/* 4. Cache Distribution & Tiered TTL Cleanup */}
          <div>
            <div className="section-title">
              <span>私有缓存占用与分级 TTL 清理（Pinned 免清理 · Token 账本永久保留）</span>
            </div>
            {cacheStats && (
              <div
                style={{
                  padding: 10,
                  borderRadius: 6,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-0)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8
                }}
              >
                <div style={{ fontSize: 12, color: 'var(--text-1)' }}>
                  数据目录：<code>{cacheStats.dataRoot}</code> · 总计{' '}
                  <strong>{formatBytes(cacheStats.totalBytes)}</strong> /{' '}
                  {formatBytes(cacheStats.maxDiskBytes)} · 免清理会话 {cacheStats.pinnedOrExemptCount} 个
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {cacheStats.categories.map((c) => (
                    <span key={c.category} className="badge">
                      {c.category}: {formatBytes(c.bytes)} ({c.fileCount})
                    </span>
                  ))}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => void handleCleanup(false)}>按 TTL 规则清理过期缓存</button>
                  <button className="danger" onClick={() => void handleCleanup(true)}>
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
          </div>

          {error && <div style={{ color: '#fca5a5', fontSize: 12 }}>{error}</div>}
          {saveMessage && <div style={{ color: '#86efac', fontSize: 12 }}>{saveMessage}</div>}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button onClick={() => setSettingsOpen(false)}>取消</button>
            <button className="primary" onClick={() => void handleSave()}>
              保存设置
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
