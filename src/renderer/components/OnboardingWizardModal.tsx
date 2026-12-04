import React, { useEffect, useMemo, useState } from 'react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeResult
} from '@shared/types'
import { useRemoteHostStore } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { PRESET_DEFAULT_ARGS } from '../utils/externalIdeHelpers'
import {
  getCliInstallHint,
  pickRecommendedIdePreset,
  summarizeProbeReadiness
} from '../utils/onboardingHelpers'

type WizardStep = 1 | 2

export const OnboardingWizardModal: React.FC = () => {
  const {
    settings,
    probe,
    projects,
    onboardingOpen,
    setOnboardingOpen,
    setSettingsOpen,
    updateSettings,
    refreshProbe,
    addProjectViaDialog
  } = useWorkspaceStore()
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

  const [step, setStep] = useState<WizardStep>(1)
  const [probing, setProbing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [svnPath, setSvnPath] = useState('')
  const [defaultEngine, setDefaultEngine] = useState<EngineId>('agy')
  const [defaultMode, setDefaultMode] = useState<UnifiedMode>('approve-edits')
  const [idePresets, setIdePresets] = useState<ExternalIdePresetInfo[]>([])
  const [idePreset, setIdePreset] = useState<ExternalIdePresetId>('vscode')
  const [ideExecutablePath, setIdeExecutablePath] = useState('')
  const [ideTesting, setIdeTesting] = useState(false)
  const [ideTestResult, setIdeTestResult] = useState<OpenInExternalIdeResult | null>(null)
  const [addedProjectName, setAddedProjectName] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const readiness = useMemo(() => summarizeProbeReadiness(probe), [probe])

  const loadIdePresets = async (fallbackPreset: ExternalIdePresetId, hasExplicitExe: boolean) => {
    try {
      const list = await transport.listExternalIdePresets()
      setIdePresets(list)
      if (!hasExplicitExe) {
        setIdePreset(pickRecommendedIdePreset(list, fallbackPreset))
      }
    } catch {
      // Ignore IDE probe failure in restricted environments
    }
  }

  useEffect(() => {
    if (!onboardingOpen || !settings) return
    setStep(1)
    setError(null)
    setIdeTestResult(null)
    setSvnPath(settings.svnPath ?? '')
    setDefaultEngine(
      probe
        ? settings.defaultEngine === 'codex' && probe.codex.available
          ? 'codex'
          : settings.defaultEngine === 'agy' && probe.agy.available
            ? 'agy'
            : summarizeProbeReadiness(probe).recommendedEngine
        : settings.defaultEngine
    )
    setDefaultMode(settings.defaultMode)
    setIdePreset(settings.externalIde.preset)
    setIdeExecutablePath(settings.externalIde.executablePath ?? '')
    void loadIdePresets(settings.externalIde.preset, Boolean(settings.externalIde.executablePath))
  }, [onboardingOpen, settings])

  if (!onboardingOpen || !settings) return null

  const currentPresetInfo = idePresets.find((p) => p.id === idePreset) ?? null
  const probeItems = probe ? [probe.agy, probe.codex, probe.git, probe.svn] : []

  const handleRefreshProbe = async () => {
    setProbing(true)
    setError(null)
    try {
      await refreshProbe()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  const handleBrowseSvn = async () => {
    const picked = await transport.pickExecutable('选择 svn.exe')
    if (picked) {
      setSvnPath(picked)
    }
  }

  const handleApplySvnAndProbe = async () => {
    setProbing(true)
    setError(null)
    try {
      await updateSettings({ svnPath: svnPath.trim() || null })
      await refreshProbe()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProbing(false)
    }
  }

  const handleBrowseIde = async () => {
    const picked = await transport.pickExecutable('选择外部 IDE 可执行文件 (.exe)')
    if (picked) {
      setIdeExecutablePath(picked)
      setIdeTestResult(null)
    }
  }

  const getSelectedIdeArgs = (): string[] => {
    if (idePreset === settings.externalIde.preset && settings.externalIde.argsTemplate.length > 0) {
      return [...settings.externalIde.argsTemplate]
    }
    const info = idePresets.find((p) => p.id === idePreset)
    if (info && info.defaultArgsTemplate.length > 0) {
      return [...info.defaultArgsTemplate]
    }
    return [...PRESET_DEFAULT_ARGS[idePreset]]
  }

  const handleTestIde = async () => {
    setIdeTesting(true)
    setIdeTestResult(null)
    try {
      const res = await transport.testExternalIde({
        preset: idePreset,
        executablePath: ideExecutablePath.trim() || null,
        argsTemplate: getSelectedIdeArgs()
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

  const handleAddFirstProject = async () => {
    setError(null)
    try {
      const created = await addProjectViaDialog()
      if (created) {
        setAddedProjectName(created.name)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSkip = async () => {
    setSaving(true)
    setError(null)
    try {
      await updateSettings({ onboardingCompleted: true })
      setOnboardingOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleFinish = async () => {
    setSaving(true)
    setError(null)
    try {
      await updateSettings({
        svnPath: svnPath.trim() || null,
        defaultEngine,
        defaultMode,
        externalIde: {
          preset: idePreset,
          executablePath: ideExecutablePath.trim() || null,
          argsTemplate: getSelectedIdeArgs()
        },
        onboardingCompleted: true
      })
      await refreshProbe()
      setOnboardingOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleOpenFullSettings = async () => {
    await handleSkip()
    setSettingsOpen(true)
  }

  const handleSwitchToRemoteHost = async () => {
    await handleSkip()
    openConnectView()
  }

  return (
    <div className="modal-backdrop">
      <div className="modal-card onboarding-modal" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>欢迎使用 Patchbay · 环境首启向导</strong>
            <span className="badge">v0.1.0</span>
          </div>
          <div className="onboarding-steps">
            <button
              className={step === 1 ? 'primary' : 'ghost'}
              style={{ fontSize: 11.5 }}
              onClick={() => setStep(1)}
            >
              1. 环境探针
            </button>
            <button
              className={step === 2 ? 'primary' : 'ghost'}
              style={{ fontSize: 11.5 }}
              onClick={() => setStep(2)}
            >
              2. 默认偏好与外部 IDE
            </button>
          </div>
        </div>

        <div className="modal-body">
          {step === 1 && (
            <>
              <div
                className={`onboarding-summary-banner ${
                  readiness.hasAnyAgent ? 'ready' : 'warn'
                }`}
              >
                <div>
                  <strong>
                    本地工具链就绪度：{readiness.readyCount} / {readiness.totalCount}
                  </strong>
                  <div style={{ fontSize: 12, opacity: 0.92, marginTop: 2 }}>
                    {readiness.hasAnyAgent
                      ? '已检测到可用的 Coding Agent CLI，可立即发起跨项目会话、内联 Diff 审阅与 VCS 视图。'
                      : '暂未检测到 agy 或 codex CLI；仍可独立使用右侧文件树、VCS 与持久化终端，安装任一 CLI 后点击重新探测即可。'}
                  </div>
                </div>
                <button disabled={probing} onClick={() => void handleRefreshProbe()}>
                  {probing ? '探测中...' : '重新探测'}
                </button>
              </div>

              <div className="onboarding-probe-grid">
                {probeItems.map((item) => {
                  const guide = getCliInstallHint(item.name)
                  return (
                    <div
                      key={item.name}
                      className={`onboarding-probe-card ${item.available ? 'ok' : 'missing'}`}
                    >
                      <div className="onboarding-probe-top">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span
                            className="status-dot"
                            style={{
                              background: item.available
                                ? 'var(--green)'
                                : item.name === 'svn'
                                  ? 'var(--text-2)'
                                  : 'var(--amber)'
                            }}
                          />
                          <strong>{guide.title}</strong>
                        </div>
                        <span className="badge">
                          {item.available
                            ? item.version || '已就绪'
                            : item.name === 'svn'
                              ? '可选 · 未配置'
                              : '未检测到'}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-1)' }}>{item.message}</div>
                      {!item.available && (
                        <div style={{ fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.45 }}>
                          {guide.hint}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="ide-settings-box">
                <div className="section-title" style={{ marginBottom: 0 }}>
                  <span>SVN 快捷配置（可选 · Windows 若未加入 PATH 可直接指定 svn.exe）</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                    placeholder="例如 C:\Program Files\TortoiseSVN\bin\svn.exe（不使用 SVN 可留空）"
                    value={svnPath}
                    onChange={(e) => setSvnPath(e.target.value)}
                  />
                  <button onClick={() => void handleBrowseSvn()}>浏览...</button>
                  <button disabled={probing} onClick={() => void handleApplySvnAndProbe()}>
                    应用并重测
                  </button>
                </div>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <div className="ide-settings-box">
                <div className="section-title" style={{ marginBottom: 0 }}>
                  <span>默认 Agent 引擎与权限模式锁</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-1)' }}>新建会话默认引擎</span>
                    <select
                      value={defaultEngine}
                      onChange={(e) => setDefaultEngine(e.target.value as EngineId)}
                    >
                      <option value="agy">
                        Antigravity (agy) {probe?.agy.available ? '· 已就绪' : '· 未检测到'}
                      </option>
                      <option value="codex">
                        OpenAI Codex (codex) {probe?.codex.available ? '· 已就绪' : '· 未检测到'}
                      </option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-1)' }}>默认权限安全档位</span>
                    <select
                      value={defaultMode}
                      onChange={(e) => setDefaultMode(e.target.value as UnifiedMode)}
                    >
                      <option value="read-only">只读模式（严禁写文件与执行变更）</option>
                      <option value="approve-edits">审批模式（推荐 · 写操作需人工确认）</option>
                      <option value="auto">自动模式（信任工作区自动执行）</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="ide-settings-box">
                <div className="section-title" style={{ marginBottom: 0 }}>
                  <span>外部 IDE 一键定位快捷设置（深度改代码直达 file:line）</span>
                  <button
                    onClick={() =>
                      void loadIdePresets(idePreset, Boolean(ideExecutablePath.trim()))
                    }
                  >
                    重新探测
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
                          title={p.detectedPath ?? '未在本机自动探测到'}
                          onClick={() => {
                            setIdePreset(p.id)
                            setIdeTestResult(null)
                          }}
                        >
                          <span
                            className="status-dot"
                            style={{ background: p.available ? 'var(--green)' : 'var(--text-2)' }}
                          />
                          <strong>{p.label}</strong>
                          <span className="ellipsis" style={{ fontSize: 11, color: 'var(--text-2)' }}>
                            {p.available ? '已探测' : '未检测到'}
                          </span>
                        </div>
                      ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <select
                    value={idePreset}
                    onChange={(e) => {
                      setIdePreset(e.target.value as ExternalIdePresetId)
                      setIdeTestResult(null)
                    }}
                    style={{ width: 170 }}
                  >
                    <option value="vscode">VS Code</option>
                    <option value="antigravity">Antigravity IDE</option>
                    <option value="rider">JetBrains Rider</option>
                    <option value="custom">自定义 IDE</option>
                  </select>
                  <input
                    style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                    placeholder={
                      currentPresetInfo?.detectedPath
                        ? `留空自动使用：${currentPresetInfo.detectedPath}`
                        : '留空自动探测，或手动指定 IDE .exe 路径'
                    }
                    value={ideExecutablePath}
                    onChange={(e) => {
                      setIdeExecutablePath(e.target.value)
                      setIdeTestResult(null)
                    }}
                  />
                  <button onClick={() => void handleBrowseIde()}>浏览...</button>
                  <button disabled={ideTesting} onClick={() => void handleTestIde()}>
                    {ideTesting ? '测试中...' : '测试唤起'}
                  </button>
                </div>

                {ideTestResult && (
                  <div className={`ide-test-result ${ideTestResult.launched ? 'ok' : 'error'}`}>
                    {ideTestResult.launched ? '✓ ' : '✗ '}
                    {ideTestResult.message ||
                      (ideTestResult.launched ? '外部 IDE 唤起成功' : '外部 IDE 唤起失败')}
                  </div>
                )}
              </div>

              <div className="ide-settings-box">
                <div className="section-title" style={{ marginBottom: 0 }}>
                  <span>快速添加首个项目（可选）</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <button onClick={() => void handleAddFirstProject()}>+ 选择项目目录</button>
                  <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                    {addedProjectName
                      ? `已添加项目：${addedProjectName}（共 ${projects.length} 个项目）`
                      : projects.length > 0
                        ? `当前已有 ${projects.length} 个项目`
                        : 'Patchbay 不会往你的业务仓库写入任何临时文件，所有快照与账本均隔离在私有数据目录。'}
                  </span>
                </div>
              </div>
            </>
          )}

          {error && <div style={{ color: '#fca5a5', fontSize: 12 }}>{error}</div>}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingTop: 4,
              borderTop: '1px solid var(--border)'
            }}
          >
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="ghost" disabled={saving} onClick={() => void handleSkip()}>
                稍后配置
              </button>
              <button
                className="ghost"
                disabled={saving}
                onClick={() => void handleOpenFullSettings()}
              >
                打开完整设置中心
              </button>
              {isLocalElectron && (
                <button
                  className="ghost"
                  disabled={saving}
                  title="本机作为副机免配本地 CLI，经私网隧道直连主力机完整工作台"
                  onClick={() => void handleSwitchToRemoteHost()}
                >
                  连接远程主机 (Remote Host)
                </button>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {step === 2 && (
                <button disabled={saving} onClick={() => setStep(1)}>
                  上一步
                </button>
              )}
              {step === 1 ? (
                <button className="primary" onClick={() => setStep(2)}>
                  下一步：偏好与外部 IDE
                </button>
              ) : (
                <button className="primary" disabled={saving} onClick={() => void handleFinish()}>
                  {saving ? '保存中...' : '完成并进入 Patchbay'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
