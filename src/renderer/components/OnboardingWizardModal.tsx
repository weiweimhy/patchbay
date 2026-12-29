import React, { useEffect, useMemo, useRef, useState } from 'react'
import '../styles/10-modals-settings.css'
import { useShallow } from 'zustand/react/shallow'
import { Check, Copy, FolderPlus, RefreshCw, Sparkles, X } from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type {
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeResult,
  Project
} from '@shared/types'
import { useRemoteHostStore } from '../stores/remoteHostStore'
import { pushToast } from '../stores/toastStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { hasLocalIpcBridge, transport } from '../transport/ElectronIpcTransport'
import { PRESET_DEFAULT_ARGS } from '../utils/externalIdeHelpers'
import { copyToClipboard } from '../utils/clipboard'
import {
  getCliInstallHint,
  pickRecommendedIdePreset,
  resolveOnboardingDefaultEngine,
  summarizeProbeReadiness
} from '../utils/onboardingHelpers'
import { ModalShell } from './ModalShell'

type WizardStep = 1 | 2

interface SvnProbeFeedback {
  ok: boolean
  message: string
}

const OnboardingWizardModalContent: React.FC = () => {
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
  } = useWorkspaceStore(
    useShallow((s) => ({
      settings: s.settings,
      probe: s.probe,
      projects: s.projects,
      onboardingOpen: s.onboardingOpen,
      setOnboardingOpen: s.setOnboardingOpen,
      setSettingsOpen: s.setSettingsOpen,
      updateSettings: s.updateSettings,
      refreshProbe: s.refreshProbe,
      addProjectViaDialog: s.addProjectViaDialog
    }))
  )
  const openConnectView = useRemoteHostStore((s) => s.openConnectView)
  const isLocalElectron = hasLocalIpcBridge()

  const [step, setStep] = useState<WizardStep>(1)
  const [probing, setProbing] = useState(false)
  const [probingIde, setProbingIde] = useState(false)
  const [saving, setSaving] = useState(false)
  const [svnPath, setSvnPath] = useState('')
  const [svnFeedback, setSvnFeedback] = useState<SvnProbeFeedback | null>(null)
  const [defaultEngine, setDefaultEngine] = useState<EngineId>('agy')
  const [engineTouched, setEngineTouched] = useState(false)
  const [defaultMode, setDefaultMode] = useState<UnifiedMode>('approve-edits')
  const [idePresets, setIdePresets] = useState<ExternalIdePresetInfo[]>([])
  const [idePreset, setIdePreset] = useState<ExternalIdePresetId>('vscode')
  const [ideExecutablePath, setIdeExecutablePath] = useState('')
  const [ideTesting, setIdeTesting] = useState(false)
  const [ideTestResult, setIdeTestResult] = useState<OpenInExternalIdeResult | null>(null)
  const [addedProject, setAddedProject] = useState<Project | null>(null)
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const wasOpenRef = useRef(false)
  const step1TabRef = useRef<HTMLButtonElement | null>(null)
  const mountedRef = useRef(true)
  const ideSeqRef = useRef(0)
  const ideTouchedRef = useRef(false)
  const browseInFlightRef = useRef(false)
  const actionInFlightRef = useRef(false)

  const readiness = useMemo(() => summarizeProbeReadiness(probe), [probe])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      ideSeqRef.current += 1
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const loadIdePresets = async (fallbackPreset: ExternalIdePresetId, hasExplicitExe: boolean) => {
    const reqSeq = ++ideSeqRef.current
    setProbingIde(true)
    try {
      const list = await transport.listExternalIdePresets()
      if (!mountedRef.current || reqSeq !== ideSeqRef.current) return
      setIdePresets(list)
      if (!hasExplicitExe && !ideTouchedRef.current) {
        setIdePreset(pickRecommendedIdePreset(list, fallbackPreset))
      }
    } catch {
      // Ignore IDE probe failure in restricted environments
    } finally {
      if (mountedRef.current && reqSeq === ideSeqRef.current) {
        setProbingIde(false)
      }
    }
  }

  useEffect(() => {
    if (!onboardingOpen || !settings) {
      wasOpenRef.current = false
      ideSeqRef.current += 1
      ideTouchedRef.current = false
      return
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true
      ideTouchedRef.current = false
      setStep(1)
      setError(null)
      setSvnFeedback(null)
      setIdeTestResult(null)
      setAddedProject(null)
      setEngineTouched(false)
      setSvnPath(settings.svnPath ?? '')
      setDefaultEngine(resolveOnboardingDefaultEngine(probe, settings.defaultEngine))
      setDefaultMode(settings.defaultMode)
      setIdePreset(settings.externalIde.preset)
      setIdeExecutablePath(settings.externalIde.executablePath ?? '')
      void loadIdePresets(settings.externalIde.preset, Boolean(settings.externalIde.executablePath))
    }
  }, [onboardingOpen, settings, probe])

  // Dynamically sync recommended default engine after re-probing if the user hasn't manually chosen one
  useEffect(() => {
    if (!onboardingOpen || !settings || !probe || engineTouched) return
    setDefaultEngine(resolveOnboardingDefaultEngine(probe, settings.defaultEngine))
  }, [onboardingOpen, settings, probe, engineTouched])

  const idePresetCards = useMemo(() => {
    const byId = new Map(idePresets.map((p) => [p.id, p]))
    const defaults: Array<{ id: ExternalIdePresetId; label: string; subtitle: string; isCustom?: boolean }> = [
      { id: 'vscode', label: 'VS Code', subtitle: '未在本机自动探测到' },
      { id: 'cursor', label: 'Cursor', subtitle: '未在本机自动探测到' },
      { id: 'antigravity', label: 'Antigravity IDE', subtitle: '未在本机自动探测到' },
      { id: 'rider', label: 'JetBrains Rider', subtitle: '未在本机自动探测到' },
      { id: 'custom', label: '自定义 IDE', subtitle: '手动指定任意编辑器 .exe', isCustom: true }
    ]
    return defaults.map((item) => {
      const detected = byId.get(item.id)
      return {
        ...item,
        label: detected?.label || item.label,
        available: item.isCustom ? true : Boolean(detected?.available),
        detectedPath: detected?.detectedPath ?? null
      }
    })
  }, [idePresets])

  if (!onboardingOpen || !settings) return null

  const currentPresetInfo = idePresets.find((p) => p.id === idePreset) ?? null
  const probeItems = probe
    ? [probe.agy, probe.codex, ...(probe.workbuddy ? [probe.workbuddy] : []), probe.git, probe.svn]
    : []
  const selectedEngineAvailable =
    defaultEngine === 'agy'
      ? Boolean(probe?.agy.available)
      : defaultEngine === 'codex'
        ? Boolean(probe?.codex.available)
        : Boolean(probe?.workbuddy?.available)

  const handleCopyCommand = async (command: string) => {
    const ok = await copyToClipboard(command)
    if (ok) {
      setCopiedCommand(command)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCommand(null)
        copyTimerRef.current = null
      }, 1800)
      pushToast({ message: `已复制命令：${command}`, tone: 'success', durationMs: 2200 })
    } else {
      setError('复制命令失败，请手动选中复制。')
    }
  }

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
    if (browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择 svn.exe')
      if (picked && mountedRef.current) {
        setSvnPath(picked)
        setSvnFeedback(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(`选择 svn.exe 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleApplySvnAndProbe = async () => {
    setProbing(true)
    setError(null)
    setSvnFeedback(null)
    try {
      await updateSettings({ svnPath: svnPath.trim() || null })
      await refreshProbe()
      const svnProbe = useWorkspaceStore.getState().probe?.svn
      if (svnProbe?.available) {
        setSvnFeedback({
          ok: true,
          message: `SVN 探测成功：${svnProbe.version ? `v${svnProbe.version}` : '已就绪'}${
            svnProbe.executablePath ? `（${svnProbe.executablePath}）` : ''
          }`
        })
      } else {
        setSvnFeedback({
          ok: false,
          message: svnProbe?.message || '未检测到可用 svn.exe，请核对路径或留空继续使用。'
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      setSvnFeedback({ ok: false, message: `SVN 探测失败：${msg}` })
    } finally {
      setProbing(false)
    }
  }

  const handleBrowseIde = async () => {
    if (browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择外部 IDE 可执行文件 (.exe)')
      if (picked && mountedRef.current) {
        ideTouchedRef.current = true
        setIdeExecutablePath(picked)
        setIdeTestResult(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(`选择外部 IDE 路径失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      browseInFlightRef.current = false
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
        setAddedProject(created)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSkip = async (): Promise<boolean> => {
    if (saving || probing || actionInFlightRef.current) return false
    actionInFlightRef.current = true
    setSaving(true)
    setError(null)
    try {
      await updateSettings({ onboardingCompleted: true })
      if (mountedRef.current) {
        setOnboardingOpen(false)
      }
      return true
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
      return false
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setSaving(false)
      }
    }
  }

  const handleFinish = async () => {
    if (saving || probing || actionInFlightRef.current) return
    actionInFlightRef.current = true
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
      if (mountedRef.current) {
        setOnboardingOpen(false)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setSaving(false)
      }
    }
  }

  const handleOpenFullSettings = async () => {
    const skipped = await handleSkip()
    if (skipped && mountedRef.current) {
      setSettingsOpen(true)
    }
  }

  const handleSwitchToRemoteHost = () => {
    setOnboardingOpen(false)
    openConnectView()
  }

  return (
    <ModalShell
      open={onboardingOpen}
      onClose={() => void handleSkip()}
      busy={saving || probing}
      ariaLabel="欢迎使用 Patchbay · 环境首启向导"
      cardClassName="onboarding-modal"
      initialFocusRef={step1TabRef}
    >
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Sparkles size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <strong className="ellipsis">欢迎使用 Patchbay · 环境首启向导</strong>
          <span className="badge">v0.4.0</span>
        </div>
        <button
          type="button"
          className="icon-btn"
          disabled={saving}
          title="稍后配置并关闭 (Esc)"
          aria-label="关闭首启向导"
          onClick={() => void handleSkip()}
        >
          <X size={15} />
        </button>
      </div>

      {/* Visual Two-Step Progress Stepper */}
      <div className="onboarding-stepper" role="tablist" aria-label="向导步骤">
        <button
          ref={step1TabRef}
          type="button"
          role="tab"
          aria-selected={step === 1}
          className={`onboarding-step-pill ${step === 1 ? 'active' : 'completed'}`}
          onClick={() => setStep(1)}
        >
          <span className="onboarding-step-dot">
            {step > 1 ? <Check size={12} strokeWidth={2.6} /> : '1'}
          </span>
          <span className="onboarding-step-text">
            <strong>环境探针</strong>
            <small>检测 CLI 与 SVN 路径</small>
          </span>
        </button>
        <div className={`onboarding-step-line ${step > 1 ? 'done' : ''}`} aria-hidden="true" />
        <button
          type="button"
          role="tab"
          aria-selected={step === 2}
          className={`onboarding-step-pill ${step === 2 ? 'active' : ''}`}
          onClick={() => setStep(2)}
        >
          <span className="onboarding-step-dot">2</span>
          <span className="onboarding-step-text">
            <strong>默认偏好与外部 IDE</strong>
            <small>引擎、权限锁与首个项目</small>
          </span>
        </button>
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
                    : '暂未检测到 agy、codex 或 workbuddy CLI；仍可独立使用右侧文件树、VCS 与持久化终端，安装任一 CLI 后点击重新探测即可。'}
                </div>
              </div>
              <button type="button" disabled={probing} onClick={() => void handleRefreshProbe()}>
                <RefreshCw size={12} className={probing ? 'spin' : undefined} />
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
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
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
                        <strong className="ellipsis">{guide.title}</strong>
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
                    <div
                      className="settings-probe-exe ellipsis"
                      title={item.executablePath ?? '未检测到可执行路径'}
                    >
                      {item.executablePath ?? '路径：未检测到'}
                    </div>
                    {!item.available && (
                      <>
                        <div style={{ fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.45 }}>
                          {guide.hint}
                        </div>
                        {guide.commands.length > 0 && (
                          <div className="onboarding-cli-cmds">
                            {guide.commands.map((snippet) => {
                              const isCopied = copiedCommand === snippet.command
                              return (
                                <div key={snippet.command} className="onboarding-cli-cmd-row">
                                  <span className="onboarding-cli-cmd-label">{snippet.label}</span>
                                  <code className="onboarding-cli-cmd-code" title={snippet.command}>
                                    {snippet.command}
                                  </code>
                                  <button
                                    type="button"
                                    className="ghost onboarding-cli-copy-btn"
                                    title={`复制命令：${snippet.command}`}
                                    onClick={() => void handleCopyCommand(snippet.command)}
                                  >
                                    {isCopied ? <Check size={12} /> : <Copy size={12} />}
                                    <span>{isCopied ? '已复制' : '复制'}</span>
                                  </button>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="ide-settings-box">
              <div className="section-title" style={{ marginBottom: 0 }}>
                <span>SVN 快捷配置（可选 · Windows 若未加入 PATH 可直接指定 svn.exe）</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  style={{ flex: 1, minWidth: 200, fontFamily: 'var(--mono)', fontSize: 12 }}
                  placeholder="例如 C:\Program Files\TortoiseSVN\bin\svn.exe（不使用 SVN 可留空）"
                  value={svnPath}
                  onChange={(e) => {
                    setSvnPath(e.target.value)
                    setSvnFeedback(null)
                  }}
                />
                <button type="button" onClick={() => void handleBrowseSvn()}>
                  浏览...
                </button>
                {svnPath.trim().length > 0 && (
                  <button
                    type="button"
                    disabled={probing}
                    title="清空自定义路径，改由系统 PATH 查找 svn.exe"
                    onClick={() => {
                      setSvnPath('')
                      setSvnFeedback(null)
                    }}
                  >
                    清空走 PATH
                  </button>
                )}
                <button
                  type="button"
                  disabled={probing}
                  onClick={() => void handleApplySvnAndProbe()}
                >
                  {probing ? '探测中...' : '应用并重测'}
                </button>
              </div>
              {svnFeedback && (
                <div
                  className={`onboarding-inline-feedback ${svnFeedback.ok ? 'ok' : 'warn'}`}
                  role="status"
                >
                  {svnFeedback.message}
                </div>
              )}
            </div>
          </>
        )}

        {step === 2 && (
          <>
            <div className="ide-settings-box">
              <div className="section-title" style={{ marginBottom: 0 }}>
                <span>默认 Agent 引擎与权限模式锁</span>
              </div>
              <div className="onboarding-pref-grid">
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>新建会话默认引擎</span>
                  <select
                    value={defaultEngine}
                    onChange={(e) => {
                      setEngineTouched(true)
                      setDefaultEngine(e.target.value as EngineId)
                    }}
                  >
                    <option value="agy">
                      Antigravity (agy) {probe?.agy.available ? '· 已就绪' : '· 未检测到'}
                    </option>
                    <option value="codex">
                      OpenAI Codex (codex) {probe?.codex.available ? '· 已就绪' : '· 未检测到'}
                    </option>
                    <option value="workbuddy">
                      WorkBuddy (codebuddy) {probe?.workbuddy?.available ? '· 已就绪' : '· 未检测到'}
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
                    <option value="turbo">完全权限（高风险 · 无沙箱跳过全部审批）</option>
                  </select>
                </label>
              </div>
              {probe && !selectedEngineAvailable && (
                <div className="onboarding-inline-feedback warn" role="status">
                  当前所选引擎（{defaultEngine === 'agy' ? 'Antigravity CLI' : defaultEngine === 'codex' ? 'OpenAI Codex CLI' : 'WorkBuddy / CodeBuddy CLI'}）尚未在本地探测到；你仍可先保存偏好，后续安装并完成登录即可无缝使用。
                </div>
              )}
            </div>

            <div className="ide-settings-box">
              <div className="section-title" style={{ marginBottom: 0 }}>
                <span>外部 IDE 一键定位快捷设置（深度改代码直达 file:line）</span>
                <button
                  type="button"
                  disabled={probingIde}
                  onClick={() =>
                    void loadIdePresets(idePreset, Boolean(ideExecutablePath.trim()))
                  }
                >
                  <RefreshCw size={12} className={probingIde ? 'spin' : undefined} />
                  {probingIde ? '探测中...' : '重新探测'}
                </button>
              </div>

              <div className="ide-preset-chips" role="radiogroup" aria-label="外部 IDE 预设">
                {idePresetCards.map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    role="radio"
                    aria-checked={idePreset === card.id}
                    className={`ide-preset-chip ${idePreset === card.id ? 'selected' : ''}`}
                    title={card.detectedPath ?? card.subtitle}
                    onClick={() => {
                      ideTouchedRef.current = true
                      setIdePreset(card.id)
                      setIdeTestResult(null)
                    }}
                  >
                    <div className="ide-preset-chip-top">
                      <span
                        className="status-dot"
                        style={{
                          background: card.isCustom
                            ? 'var(--accent)'
                            : card.available
                              ? 'var(--green)'
                              : 'var(--text-2)'
                        }}
                      />
                      <strong className="ellipsis">{card.label}</strong>
                    </div>
                    <span className="ide-preset-chip-path ellipsis">
                      {card.isCustom
                        ? card.subtitle
                        : card.detectedPath ?? '未在本机自动探测到'}
                    </span>
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  style={{ flex: 1, minWidth: 220, fontFamily: 'var(--mono)', fontSize: 12 }}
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
                <button type="button" onClick={() => void handleBrowseIde()}>
                  浏览...
                </button>
                {ideExecutablePath.trim().length > 0 && (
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
                <button type="button" disabled={ideTesting} onClick={() => void handleTestIde()}>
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
                <span style={{ fontSize: 11, color: 'var(--text-2)', fontWeight: 400 }}>
                  随时可在「设置 → 审阅与终端」重新打开向导
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button type="button" onClick={() => void handleAddFirstProject()}>
                  <FolderPlus size={13} />
                  选择项目目录
                </button>
                {!addedProject && (
                  <span style={{ fontSize: 12, color: 'var(--text-2)' }}>
                    {projects.length > 0
                      ? `当前已有 ${projects.length} 个项目，可继续添加或直接进入工作台。`
                      : 'Patchbay 不会往你的业务仓库写入任何临时文件，所有快照与账本均隔离在私有数据目录。'}
                  </span>
                )}
              </div>
              {addedProject && (
                <div className="onboarding-project-card" role="status">
                  <div className="onboarding-project-card-head">
                    <strong>{addedProject.name}</strong>
                    <span className="badge">
                      {addedProject.vcsType === 'none'
                        ? '无 VCS'
                        : addedProject.vcsType.toUpperCase()}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      共 {projects.length} 个项目
                    </span>
                  </div>
                  <code className="onboarding-project-card-path" title={addedProject.rootPath}>
                    {addedProject.rootPath}
                  </code>
                </div>
              )}
            </div>
          </>
        )}

        {error && (
          <div className="onboarding-error-banner" role="alert">
            {error}
          </div>
        )}
      </div>

      <div className="onboarding-footer">
        <div className="onboarding-footer-group">
          <button type="button" className="ghost" disabled={saving} onClick={() => void handleSkip()}>
            稍后配置
          </button>
          <button
            type="button"
            className="ghost"
            disabled={saving}
            onClick={() => void handleOpenFullSettings()}
          >
            打开完整设置中心
          </button>
          {isLocalElectron && (
            <button
              type="button"
              className="ghost"
              disabled={saving}
              title="本机作为副机免配本地 CLI，经私网隧道直连主力机完整工作台"
              onClick={handleSwitchToRemoteHost}
            >
              连接远程主机 (Remote Host)
            </button>
          )}
        </div>
        <div className="onboarding-footer-group">
          {step === 2 && (
            <button type="button" disabled={saving} onClick={() => setStep(1)}>
              上一步
            </button>
          )}
          {step === 1 ? (
            <button type="button" className="primary" onClick={() => setStep(2)}>
              下一步：偏好与外部 IDE
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={saving}
              onClick={() => void handleFinish()}
            >
              {saving ? '保存中...' : '完成并进入 Patchbay'}
            </button>
          )}
        </div>
      </div>
    </ModalShell>
  )
}

export const OnboardingWizardModal: React.FC = () => {
  const onboardingOpen = useWorkspaceStore((s) => s.onboardingOpen)
  if (!onboardingOpen) return null
  return <OnboardingWizardModalContent />
}
