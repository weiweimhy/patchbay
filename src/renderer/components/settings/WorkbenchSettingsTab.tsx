import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  Keyboard,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import { formatShortcutDisplay } from '@shared/shortcuts'
import type {
  DoctorCheckSeverity,
  DoctorDiagnosticsReport,
  ExternalIdePresetId,
  ExternalIdePresetInfo,
  OpenInExternalIdeResult,
  TerminalShellPreset
} from '@shared/types'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'
import {
  PRESET_DEFAULT_ARGS,
  formatArgsTemplateLines,
  parseArgsTemplateLines
} from '../../utils/externalIdeHelpers'
import {
  MAX_MANAGED_WORKTREES,
  MIN_MANAGED_WORKTREES,
  TERMINAL_SHELL_OPTIONS
} from '../../utils/settingsHelpers'
import { TERMINAL_FONT_SIZE_MAX, TERMINAL_FONT_SIZE_MIN } from '../../utils/vcsUiHelpers'
import { CliUpdateControls } from './CliUpdateControls'
import { DoctorDiagnosticZipControls } from './DoctorDiagnosticZipControls'
import { EngineAuthControls } from './EngineAuthControls'
import { SearchIndexStatusCard } from './SearchIndexStatusCard'
import { useSettingsDraft } from './SettingsDraftContext'

const FALLBACK_IDE_PRESETS: Array<{ id: ExternalIdePresetId; label: string; subtitle: string }> = [
  { id: 'vscode', label: 'VS Code', subtitle: '自动探测 Code.exe' },
  { id: 'cursor', label: 'Cursor', subtitle: '自动探测 Cursor.exe' },
  { id: 'antigravity', label: 'Antigravity IDE', subtitle: '自动探测 Antigravity' },
  { id: 'rider', label: 'JetBrains Rider', subtitle: '自动探测 rider64.exe' },
  { id: 'custom', label: '自定义外部 IDE', subtitle: '手动指定可执行文件与参数' }
]

export const WorkbenchSettingsTab: React.FC = () => {
  const {
    settings,
    probe,
    settingsOpen,
    caps,
    isReadOnlyRemote,
    hostSessionKey,
    draft,
    setDraftField,
    patchDraft,
    setError,
    refreshProbe,
    sectionClass,
    expandSectionSignal,
    consumeExpandSectionSignal,
    requestJumpToSection,
    registerTabRefreshers,
    handleOpenCliHistoryImport,
    handleOpenOnboardingWizard,
    resetRevision,
    worktreeRootDirCheck,
    maxManagedWorktreesCheck
  } = useSettingsDraft()

  const {
    diffLineWrap,
    diffCollapseUnchanged,
    terminalShell,
    terminalFontSize,
    worktreeRootDir,
    maxManagedWorktreesPerProject,
    shortcuts,
    svnPath,
    workbuddyPath,
    idePreset,
    ideExecutablePath,
    ideArgsText
  } = draft

  // Local UI state for IDE presets, CLI probe, SVN quick-verify & Patchbay Doctor
  const [idePresets, setIdePresets] = useState<ExternalIdePresetInfo[]>([])
  const [probingIde, setProbingIde] = useState(false)
  const [ideTesting, setIdeTesting] = useState(false)
  const [ideTestResult, setIdeTestResult] = useState<OpenInExternalIdeResult | null>(null)

  const [probingCli, setProbingCli] = useState(false)
  const [svnVerifying, setSvnVerifying] = useState(false)
  const [svnVerifyNotice, setSvnVerifyNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [wbVerifying, setWbVerifying] = useState(false)
  const [wbVerifyNotice, setWbVerifyNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const [doctorReport, setDoctorReport] = useState<DoctorDiagnosticsReport | null>(null)
  const [doctorLoading, setDoctorLoading] = useState(false)
  const [doctorError, setDoctorError] = useState<string | null>(null)
  const [doctorCopied, setDoctorCopied] = useState(false)
  const [doctorExpanded, setDoctorExpanded] = useState(false)

  const mountedRef = useRef(true)
  const ideSeqRef = useRef(0)
  const doctorSeqRef = useRef(0)
  const doctorAttemptedRef = useRef(false)
  const browseInFlightRef = useRef(false)
  const svnVerifyInFlightRef = useRef(false)
  const wbVerifyInFlightRef = useRef(false)
  const doctorCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      ideSeqRef.current += 1
      doctorSeqRef.current += 1
      if (doctorCopyTimerRef.current) {
        clearTimeout(doctorCopyTimerRef.current)
        doctorCopyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    setIdeTestResult(null)
    setSvnVerifyNotice(null)
    setWbVerifyNotice(null)
  }, [resetRevision])

  // Expand Doctor section when jumped via Settings Search (consume once so collapsing stays respected)
  useEffect(() => {
    if (expandSectionSignal?.sectionId === 'section-doctor') {
      setDoctorExpanded(true)
      consumeExpandSectionSignal('section-doctor')
    }
  }, [expandSectionSignal, consumeExpandSectionSignal])

  // Invalidate in-flight probes/diagnostics when switching host
  useEffect(() => {
    ideSeqRef.current += 1
    doctorSeqRef.current += 1
    doctorAttemptedRef.current = false
    setDoctorReport(null)
    setDoctorError(null)
    setDoctorLoading(false)
    setIdePresets([])
    setProbingIde(false)
    setSvnVerifyNotice(null)
    setWbVerifyNotice(null)
    setIdeTestResult(null)
  }, [hostSessionKey])

  const refreshIdePresets = useCallback(async () => {
    const reqSeq = ++ideSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setProbingIde(true)
    try {
      const list = await transport.listExternalIdePresets()
      if (
        !mountedRef.current ||
        reqSeq !== ideSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setIdePresets(list)
    } catch {
      // Ignore probe error in restricted test environments
    } finally {
      if (
        mountedRef.current &&
        reqSeq === ideSeqRef.current &&
        hostKey === hostSessionKeyRef.current
      ) {
        setProbingIde(false)
      }
    }
  }, [])

  useEffect(() => {
    registerTabRefreshers({ refreshIdePresets })
    return () => {
      registerTabRefreshers({ refreshIdePresets: undefined })
    }
  }, [registerTabRefreshers, refreshIdePresets])

  useEffect(() => {
    if (!settingsOpen) return
    void refreshIdePresets()
  }, [settingsOpen, hostSessionKey, refreshIdePresets])

  const handleRefreshCliProbe = useCallback(async () => {
    setProbingCli(true)
    try {
      await refreshProbe()
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setProbingCli(false)
      }
    }
  }, [refreshProbe, setError])

  const runDoctorCheck = useCallback(async () => {
    const reqSeq = ++doctorSeqRef.current
    const hostKey = hostSessionKeyRef.current
    doctorAttemptedRef.current = true
    if (isReadOnlyRemote) {
      setDoctorReport(null)
      setDoctorError(null)
      setDoctorLoading(false)
      return
    }
    setDoctorLoading(true)
    setDoctorError(null)
    try {
      const report = await transport.runDoctorDiagnostics()
      if (
        !mountedRef.current ||
        reqSeq !== doctorSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setDoctorReport(report)
    } catch (err) {
      if (
        !mountedRef.current ||
        reqSeq !== doctorSeqRef.current ||
        hostKey !== hostSessionKeyRef.current
      ) {
        return
      }
      setDoctorError(err instanceof Error ? err.message : String(err))
    } finally {
      if (
        mountedRef.current &&
        reqSeq === doctorSeqRef.current &&
        hostKey === hostSessionKeyRef.current
      ) {
        setDoctorLoading(false)
      }
    }
  }, [isReadOnlyRemote])

  useEffect(() => {
    if (!settingsOpen || isReadOnlyRemote) return
    if (!doctorReport && !doctorLoading && !doctorError && !doctorAttemptedRef.current) {
      void runDoctorCheck()
    }
  }, [settingsOpen, isReadOnlyRemote, doctorReport, doctorLoading, doctorError, runDoctorCheck])

  const handleCopyDoctorSummary = useCallback(async () => {
    if (!doctorReport) return
    const ok = await copyToClipboard(doctorReport.redactedSummaryText)
    if (!ok) {
      setDoctorError('剪贴板写入受限，请稍后重试复制诊断摘要')
      return
    }
    setDoctorCopied(true)
    if (doctorCopyTimerRef.current) clearTimeout(doctorCopyTimerRef.current)
    doctorCopyTimerRef.current = setTimeout(() => {
      doctorCopyTimerRef.current = null
      if (mountedRef.current) {
        setDoctorCopied(false)
      }
    }, 1800)
  }, [doctorReport])

  const currentPresetInfo = useMemo(
    () => idePresets.find((p) => p.id === idePreset) ?? null,
    [idePresets, idePreset]
  )

  const idePresetCards = useMemo(
    () =>
      FALLBACK_IDE_PRESETS.map((fallback) => {
        const detected = idePresets.find((p) => p.id === fallback.id)
        return {
          id: fallback.id,
          label: detected?.label ?? fallback.label,
          available: detected?.available ?? false,
          detectedPath: detected?.detectedPath ?? null,
          subtitle: fallback.subtitle,
          isCustom: fallback.id === 'custom'
        }
      }),
    [idePresets]
  )

  const handlePresetChange = (nextPreset: ExternalIdePresetId) => {
    if (isReadOnlyRemote) return
    const info = idePresets.find((p) => p.id === nextPreset)
    const defaultArgs =
      info && info.defaultArgsTemplate.length > 0
        ? info.defaultArgsTemplate
        : PRESET_DEFAULT_ARGS[nextPreset]
    patchDraft({
      idePreset: nextPreset,
      ideArgsText: formatArgsTemplateLines(defaultArgs)
    })
    setIdeTestResult(null)
  }

  const handleBrowseIdeExecutable = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择外部 IDE 可执行文件 (.exe)')
      if (picked && mountedRef.current) {
        setDraftField('ideExecutablePath', picked)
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
      if (mountedRef.current) {
        setIdeTestResult(res)
      }
    } catch (err) {
      if (mountedRef.current) {
        setIdeTestResult({
          launched: false,
          executablePath: ideExecutablePath.trim(),
          args: [],
          message: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      if (mountedRef.current) {
        setIdeTesting(false)
      }
    }
  }

  const handleBrowseWorktreeRootDir = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickDirectory()
      if (picked && mountedRef.current) {
        setDraftField('worktreeRootDir', picked)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(`选择 Worktree 根目录失败：${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleBrowseWorkBuddy = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择 WorkBuddy / CodeBuddy CLI 可执行文件')
      if (picked && mountedRef.current) {
        setDraftField('workbuddyPath', picked)
        setWbVerifyNotice(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setWbVerifyNotice({
          ok: false,
          text: `选择 WorkBuddy CLI 失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleQuickVerifyWorkBuddy = async () => {
    if (!settings || isReadOnlyRemote || wbVerifying || wbVerifyInFlightRef.current) return
    wbVerifyInFlightRef.current = true
    const hostKey = hostSessionKeyRef.current
    setWbVerifying(true)
    setWbVerifyNotice(null)
    const prevPath = settings.workbuddyPath ?? null
    const candidatePath = workbuddyPath.trim() || null
    const temporarilySwapped = candidatePath !== prevPath
    try {
      let latestWb = useWorkspaceStore.getState().probe?.workbuddy
      if (temporarilySwapped) {
        const probed = await transport.probeEnvironment({ workbuddyPathOverride: candidatePath })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestWb = probed.workbuddy
      } else {
        await refreshProbe()
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestWb = useWorkspaceStore.getState().probe?.workbuddy
      }
      if (latestWb?.available) {
        setWbVerifyNotice({
          ok: true,
          text: `WorkBuddy CLI 可用${latestWb.version ? ` (${latestWb.version})` : ''} · ${
            latestWb.executablePath ?? latestWb.message
          }${temporarilySwapped ? '（仅探测未落盘，点击「保存设置」生效）' : ''}`
        })
      } else {
        setWbVerifyNotice({
          ok: false,
          text: latestWb?.message ?? '未检测到可用 WorkBuddy / CodeBuddy CLI，请检查路径或安装 @tencent-ai/codebuddy-code。'
        })
      }
    } catch (err) {
      if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
      setWbVerifyNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      wbVerifyInFlightRef.current = false
      if (mountedRef.current) {
        setWbVerifying(false)
      }
    }
  }

  const handleBrowseSvn = async () => {
    if (isReadOnlyRemote || browseInFlightRef.current) return
    browseInFlightRef.current = true
    try {
      const picked = await transport.pickExecutable('选择 svn.exe')
      if (picked && mountedRef.current) {
        setDraftField('svnPath', picked)
        setSvnVerifyNotice(null)
      }
    } catch (err) {
      if (mountedRef.current) {
        setSvnVerifyNotice({
          ok: false,
          text: `选择 svn.exe 失败：${err instanceof Error ? err.message : String(err)}`
        })
      }
    } finally {
      browseInFlightRef.current = false
    }
  }

  const handleQuickVerifySvn = async () => {
    if (!settings || isReadOnlyRemote || svnVerifying || svnVerifyInFlightRef.current) return
    svnVerifyInFlightRef.current = true
    const hostKey = hostSessionKeyRef.current
    setSvnVerifying(true)
    setSvnVerifyNotice(null)
    const prevSvnPath = settings.svnPath ?? null
    const candidateSvnPath = svnPath.trim() || null
    const temporarilySwapped = candidateSvnPath !== prevSvnPath
    try {
      let latestSvn = useWorkspaceStore.getState().probe?.svn
      if (temporarilySwapped) {
        const probed = await transport.probeEnvironment({ svnPathOverride: candidateSvnPath })
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestSvn = probed.svn
      } else {
        await refreshProbe()
        if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
        latestSvn = useWorkspaceStore.getState().probe?.svn
      }
      if (latestSvn?.available) {
        setSvnVerifyNotice({
          ok: true,
          text: `SVN 可用${latestSvn.version ? ` (${latestSvn.version})` : ''} · ${
            latestSvn.executablePath ?? latestSvn.message
          }${temporarilySwapped ? '（仅探测未落盘，点击「保存设置」生效）' : ''}`
        })
      } else {
        setSvnVerifyNotice({
          ok: false,
          text: latestSvn?.message ?? '未检测到可用 svn.exe，请检查路径是否正确。'
        })
      }
    } catch (err) {
      if (!mountedRef.current || hostKey !== hostSessionKeyRef.current) return
      setSvnVerifyNotice({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      svnVerifyInFlightRef.current = false
      if (mountedRef.current) {
        setSvnVerifying(false)
      }
    }
  }

  return (
    <>
      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
        <div
          className={sectionClass('section-diff-review')}
          data-settings-section="section-diff-review"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">Diff 与代码审阅偏好</h3>
              <p className="settings-section-desc">
                控制右侧全文内联 Diff 与只读代码预览的默认显示行为（与右栏顶部快捷图标双向同步）。
              </p>
            </div>
          </div>

          <div className="ide-settings-box">
            <div className="settings-two-col">
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={diffLineWrap}
                  onChange={(e) => setDraftField('diffLineWrap', e.target.checked)}
                />
                <span>Diff 与代码预览默认开启自动换行（Soft Wrap）</span>
              </label>
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={diffCollapseUnchanged}
                  onChange={(e) => setDraftField('diffCollapseUnchanged', e.target.checked)}
                />
                <span>内联 Diff 默认折叠未改动上下文行（聚焦变更块）</span>
              </label>
            </div>
          </div>
        </div>

        <div className="settings-divider" />

        <div
          className={sectionClass('section-terminal-prefs')}
          data-settings-section="section-terminal-prefs"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">集成终端偏好</h3>
              <p className="settings-section-desc">
                指定新建项目终端所使用的默认 Shell（已打开的终端不受影响）以及终端字体大小。
              </p>
            </div>
          </div>

          <div className="ide-settings-box">
            <div className="settings-two-col">
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, color: 'var(--text-1)' }}>新建终端默认 Shell</span>
                <select
                  aria-label="新建终端默认 Shell"
                  value={terminalShell}
                  onChange={(e) =>
                    setDraftField('terminalShell', e.target.value as TerminalShellPreset)
                  }
                >
                  {TERMINAL_SHELL_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  {TERMINAL_SHELL_OPTIONS.find((o) => o.id === terminalShell)?.hint}
                </span>
              </label>

              <label className="settings-range-field" style={{ alignSelf: 'center' }}>
                <div className="settings-range-head">
                  <span>集成终端字号（Ctrl + / - 亦可微调）</span>
                  <code>{terminalFontSize} px</code>
                </div>
                <input
                  type="range"
                  aria-label="集成终端字号"
                  min={TERMINAL_FONT_SIZE_MIN}
                  max={TERMINAL_FONT_SIZE_MAX}
                  step={0.5}
                  value={terminalFontSize}
                  onChange={(e) => setDraftField('terminalFontSize', Number(e.target.value))}
                />
              </label>
            </div>
            <div className="settings-terminal-shortcut-banner">
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                终端支持类原生快捷键（新建{' '}
                <code>{formatShortcutDisplay(shortcuts.terminalNewTab)}</code> · 关闭{' '}
                <code>{formatShortcutDisplay(shortcuts.terminalCloseTab)}</code> · 切标签{' '}
                <code>{formatShortcutDisplay(shortcuts.tabNext)}</code>）与 Shell 键位直通。
              </span>
              <button
                type="button"
                className="ghost"
                style={{ flexShrink: 0 }}
                onClick={() => void requestJumpToSection('shortcuts', 'section-shortcuts')}
              >
                <Keyboard size={12} />
                配置快捷键
              </button>
            </div>
          </div>
        </div>

        <div className="settings-divider" />

        <div
          className={sectionClass('section-git-worktree')}
          data-settings-section="section-git-worktree"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">Git Worktree 托管偏好</h3>
              <p className="settings-section-desc">
                配置新建 Git Worktree 的默认外部根目录与单项目数量上限（留空则自动在主仓同盘符外部{' '}
                <code>&lt;仓库名&gt;.worktrees</code> 创建，绝不污染业务仓库）。
              </p>
            </div>
          </div>

          <div className="ide-settings-box">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                默认 Worktree 根目录（可选，Windows 仓库路径过长时可指定更短目录如{' '}
                <code>D:\wt</code>）：
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  aria-label="默认 Worktree 根目录"
                  style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
                  placeholder="留空使用默认同盘符外部容器目录（<parent>/<repo>.worktrees）"
                  value={worktreeRootDir}
                  disabled={isReadOnlyRemote}
                  title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                  onChange={(e) => setDraftField('worktreeRootDir', e.target.value)}
                />
                <button
                  type="button"
                  disabled={isReadOnlyRemote}
                  title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : '选择目录'}
                  onClick={() => void handleBrowseWorktreeRootDir()}
                >
                  浏览...
                </button>
                {worktreeRootDir.trim().length > 0 && (
                  <button
                    type="button"
                    disabled={isReadOnlyRemote}
                    onClick={() => setDraftField('worktreeRootDir', '')}
                  >
                    恢复默认
                  </button>
                )}
              </div>
              {!worktreeRootDirCheck.valid && worktreeRootDirCheck.error && (
                <div className="settings-inline-notice error" role="alert">
                  <AlertTriangle size={13} />
                  <span>{worktreeRootDirCheck.error}</span>
                </div>
              )}
            </div>

            <div className="settings-two-col" style={{ marginTop: 8 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                  单项目托管 Worktree 上限（{MIN_MANAGED_WORKTREES}–{MAX_MANAGED_WORKTREES}，默认 10）
                </span>
                <input
                  type="number"
                  aria-label="单项目托管 Worktree 上限"
                  min={MIN_MANAGED_WORKTREES}
                  max={MAX_MANAGED_WORKTREES}
                  step={1}
                  value={maxManagedWorktreesPerProject}
                  disabled={isReadOnlyRemote}
                  title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
                  onChange={(e) => setDraftField('maxManagedWorktreesPerProject', e.target.value)}
                />
                <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  用于防止自动化编排或批量分叉占用过多磁盘空间。
                </span>
              </label>
            </div>
            {!maxManagedWorktreesCheck.valid && maxManagedWorktreesCheck.error && (
              <div className="settings-inline-notice error" role="alert" style={{ marginTop: 6 }}>
                <AlertTriangle size={13} />
                <span>{maxManagedWorktreesCheck.error}</span>
              </div>
            )}
          </div>
        </div>

        <div className="settings-divider" />

        <div
          className={sectionClass('section-external-ide')}
          data-settings-section="section-external-ide"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">外部 IDE 一键精准定位</h3>
              <p className="settings-section-desc">
                右键文件、行号或 Diff Hunk 时按数组参数安全唤起外部编辑器（严禁 Shell 拼接）。
              </p>
            </div>
            <button type="button" disabled={probingIde} onClick={() => void refreshIdePresets()}>
              <RefreshCw size={13} className={probingIde ? 'spin' : undefined} />
              {probingIde ? '探测中...' : '重新探测'}
            </button>
          </div>

          <div className="ide-settings-box">
            <div className="ide-preset-head-row">
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                选择 IDE 预设（点击切换默认参数模板）：
              </span>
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
                disabled={ideTesting || !caps.canOpenExternalIde || isReadOnlyRemote}
                title={caps.canOpenExternalIde ? undefined : caps.externalIdeReason ?? undefined}
                onClick={() => void handleTestExternalIde()}
              >
                <Play size={12} />
                {ideTesting ? '唤起测试中...' : '测试唤起'}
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
                  onClick={() => handlePresetChange(card.id)}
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
                    {card.isCustom ? card.subtitle : card.detectedPath ?? '未检测到'}
                  </span>
                </button>
              ))}
            </div>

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
                      : '例如 C:\\Users\\...\\Code.exe 或 Cursor.exe 或 rider64.exe'
                  }
                  value={ideExecutablePath}
                  onChange={(e) => {
                    setDraftField('ideExecutablePath', e.target.value)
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
                      setDraftField('ideExecutablePath', '')
                      setIdeTestResult(null)
                    }}
                  >
                    自动探测
                  </button>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
              >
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
                      setDraftField(
                        'ideArgsText',
                        formatArgsTemplateLines(currentPresetInfo.defaultArgsTemplate)
                      )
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
                  setDraftField('ideArgsText', e.target.value)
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
        </div>
      </fieldset>

      <div className="settings-divider" />

      <div className={sectionClass('section-cli-env')} data-settings-section="section-cli-env">
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">本地 CLI 健康探针与自定义路径</h3>
            <p className="settings-section-desc">
              检查 Antigravity、Codex、WorkBuddy、Git 与 SVN 本机可执行环境状态，并支持手动指定{' '}
              <code>svn.exe</code> 或 WorkBuddy CLI 路径。
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={isReadOnlyRemote}
              title={
                isReadOnlyRemote
                  ? caps.hostSettingsReason ?? '远端只读模式不支持导入本机 CLI 历史'
                  : '只读扫描本机 agy / codex 历史并干净导入'
              }
              onClick={() => void handleOpenCliHistoryImport()}
            >
              <History size={13} />
              导入 CLI 历史
            </button>
            <button
              type="button"
              disabled={isReadOnlyRemote}
              title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
              onClick={() => void handleOpenOnboardingWizard()}
            >
              <Sparkles size={13} />
              首启向导
            </button>
            <button
              type="button"
              disabled={probingCli}
              onClick={() => void handleRefreshCliProbe()}
            >
              <RefreshCw size={13} className={probingCli ? 'spin' : undefined} />
              {probingCli ? '探测中...' : '重新探测'}
            </button>
          </div>
        </div>

        <div className="settings-probe-grid">
          {probe &&
            [probe.agy, probe.codex, ...(probe.workbuddy ? [probe.workbuddy] : []), probe.git, probe.svn].map((item) => {
              const isOutdated = item.compatibility === 'outdated'
              const dotColor = !item.available || isOutdated ? 'var(--amber)' : 'var(--green)'
              return (
                <div key={item.name} className="settings-probe-card">
                  <div className="settings-probe-head">
                    <span className="status-dot" style={{ background: dotColor }} />
                    <strong>{item.name.toUpperCase()}</strong>
                    {item.version && <span className="badge">{item.version}</span>}
                    {isOutdated && item.minRecommendedVersion && (
                      <span className="badge warn" title={`推荐最低基线 >= ${item.minRecommendedVersion}`}>
                        低于基线 &gt;= {item.minRecommendedVersion}
                      </span>
                    )}
                  </div>
                  <div className="settings-probe-msg">{item.message}</div>
                  <div
                    className="settings-probe-exe ellipsis"
                    title={item.executablePath ?? '未检测到可执行路径'}
                  >
                    {item.executablePath ?? '路径：未检测到'}
                  </div>
                </div>
              )
            })}
        </div>

        <CliUpdateControls
          isReadOnlyRemote={isReadOnlyRemote}
          disabledReason={caps.hostSettingsReason}
          hostSessionKey={hostSessionKey}
          onRefreshProbe={handleRefreshCliProbe}
        />

        <fieldset
          className="settings-fieldset"
          disabled={isReadOnlyRemote}
          style={{ marginTop: 12 }}
        >
          <div className="settings-svn-row">
            <input
              style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
              placeholder="SVN 路径，例如 C:\Program Files\TortoiseSVN\bin\svn.exe（留空走 PATH）"
              value={svnPath}
              onChange={(e) => {
                setDraftField('svnPath', e.target.value)
                setSvnVerifyNotice(null)
              }}
            />
            <button
              type="button"
              disabled={isReadOnlyRemote}
              title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
              onClick={() => void handleBrowseSvn()}
            >
              浏览...
            </button>
            {svnPath.trim().length > 0 && (
              <button
                type="button"
                disabled={isReadOnlyRemote}
                title="清空自定义路径，改由系统 PATH 查找 svn.exe"
                onClick={() => {
                  setDraftField('svnPath', '')
                  setSvnVerifyNotice(null)
                }}
              >
                清空走 PATH
              </button>
            )}
            <button
              type="button"
              disabled={isReadOnlyRemote || svnVerifying}
              title="应用当前 SVN 路径并立即探测版本与可用性"
              onClick={() => void handleQuickVerifySvn()}
            >
              <RefreshCw size={12} className={svnVerifying ? 'spin' : undefined} />
              {svnVerifying ? '验证中...' : '快速验证'}
            </button>
          </div>
          {svnVerifyNotice && (
            <div
              className={`settings-inline-notice ${svnVerifyNotice.ok ? 'ok' : 'error'}`}
              style={{ marginTop: 8 }}
            >
              {svnVerifyNotice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
              <span>{svnVerifyNotice.text}</span>
            </div>
          )}

          <div className="settings-svn-row" style={{ marginTop: 10 }}>
            <input
              style={{ flex: 1, fontFamily: 'var(--mono)', fontSize: 12 }}
              placeholder="WorkBuddy / CodeBuddy CLI 路径（留空自动探测 PATH 与桌面端内置 CLI）"
              value={workbuddyPath}
              onChange={(e) => {
                setDraftField('workbuddyPath', e.target.value)
                setWbVerifyNotice(null)
              }}
            />
            <button
              type="button"
              disabled={isReadOnlyRemote}
              title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
              onClick={() => void handleBrowseWorkBuddy()}
            >
              浏览...
            </button>
            {workbuddyPath.trim().length > 0 && (
              <button
                type="button"
                disabled={isReadOnlyRemote}
                title="清空自定义路径，改由自动探测查找 WorkBuddy / CodeBuddy CLI"
                onClick={() => {
                  setDraftField('workbuddyPath', '')
                  setWbVerifyNotice(null)
                }}
              >
                清空自动探测
              </button>
            )}
            <button
              type="button"
              disabled={isReadOnlyRemote || wbVerifying}
              title="验证当前 WorkBuddy CLI 路径与版本"
              onClick={() => void handleQuickVerifyWorkBuddy()}
            >
              <RefreshCw size={12} className={wbVerifying ? 'spin' : undefined} />
              {wbVerifying ? '验证中...' : '快速验证'}
            </button>
          </div>
          {wbVerifyNotice && (
            <div
              className={`settings-inline-notice ${wbVerifyNotice.ok ? 'ok' : 'error'}`}
              style={{ marginTop: 8 }}
            >
              {wbVerifyNotice.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
              <span>{wbVerifyNotice.text}</span>
            </div>
          )}
        </fieldset>
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-engine-auth')}
        data-settings-section="section-engine-auth"
      >
        <EngineAuthControls
          settingsOpen={settingsOpen}
          isReadOnlyRemote={isReadOnlyRemote}
          disabledReason={caps.hostSettingsReason}
          hostSessionKey={hostSessionKey}
          onRefreshProbe={handleRefreshCliProbe}
        />
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-search-index')}
        data-settings-section="section-search-index"
      >
        <SearchIndexStatusCard
          settingsOpen={settingsOpen}
          isReadOnlyRemote={isReadOnlyRemote}
          hostSessionKey={hostSessionKey}
          disabledReason={caps.hostSettingsReason}
          onRebuilt={() => void runDoctorCheck()}
        />
      </div>

      <div className="settings-divider" />

      <div className={sectionClass('section-doctor')} data-settings-section="section-doctor">
        <div className="settings-section-head">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ghost settings-collapsible-inline-btn"
                aria-expanded={doctorExpanded}
                onClick={() => setDoctorExpanded((v) => !v)}
              >
                {doctorExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <h3 className="settings-section-title">
                  环境诊断（Patchbay Doctor · 零凭证只读自检）
                </h3>
              </button>
              {doctorReport && (
                <span
                  className={`badge ${
                    doctorReport.overallStatus === 'error'
                      ? 'danger'
                      : doctorReport.overallStatus === 'warn'
                        ? 'warn'
                        : ''
                  }`}
                >
                  {doctorReport.overallStatus === 'ok'
                    ? '自检全部正常'
                    : doctorReport.overallStatus === 'warn'
                      ? '存在提醒项'
                      : '发现异常项'}
                </span>
              )}
            </div>
            <p className="settings-section-desc">
              一站式核查 <code>settings.json</code> 异常、CLI 版本与升级命令、SQLite{' '}
              <code>PRAGMA quick_check</code> 及私有数据目录可写性与磁盘余量；报告严格脱敏，绝不输出环境变量或凭据。
            </p>
          </div>
          {!isReadOnlyRemote && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                disabled={doctorLoading}
                onClick={() => {
                  setDoctorExpanded(true)
                  void runDoctorCheck()
                }}
              >
                <RefreshCw size={13} className={doctorLoading ? 'spin' : undefined} />
                {doctorLoading ? '自检中…' : '重新自检'}
              </button>
              <button
                type="button"
                disabled={!doctorReport || doctorLoading}
                onClick={() => void handleCopyDoctorSummary()}
              >
                {doctorCopied ? <Check size={13} /> : <Copy size={13} />}
                {doctorCopied ? '已复制脱敏摘要' : '复制脱敏摘要'}
              </button>
            </div>
          )}
        </div>

        {!doctorExpanded ? null : isReadOnlyRemote ? (
          <div className="doctor-remote-readonly-hint">
            <ShieldCheck size={14} style={{ flexShrink: 0 }} />
            <span>
              当前处于远端只读模式，Patchbay Doctor 本机环境与存储诊断仅在主机桌面端开放执行。
            </span>
          </div>
        ) : (
          <div className="doctor-card">
            {doctorError && (
              <div className="settings-inline-notice error" role="alert">
                <AlertTriangle size={13} />
                <span>环境自检失败：{doctorError}</span>
              </div>
            )}

            {doctorReport ? (
              <>
                <div className="doctor-summary-bar">
                  <span className={`doctor-severity-pill is-${doctorReport.overallStatus}`}>
                    {doctorReport.overallStatus === 'ok'
                      ? '整体健康'
                      : doctorReport.overallStatus === 'warn'
                        ? '存在告警'
                        : '存在异常'}
                  </span>
                  <span className="badge">Patchbay {doctorReport.appVersion}</span>
                  <span className="badge">{doctorReport.platform}</span>
                  <span className="badge">Node {doctorReport.nodeVersion}</span>
                  <span className="doctor-checked-at">
                    检查时间：{new Date(doctorReport.checkedAt).toLocaleTimeString()}
                  </span>
                </div>

                <div className="doctor-checks-grid">
                  {(
                    [
                      {
                        key: 'settings',
                        title: 'settings.json 校验',
                        severity: doctorReport.settings.severity,
                        summary: doctorReport.settings.summary,
                        details: doctorReport.settings.issues
                      },
                      {
                        key: 'database',
                        title: 'SQLite PRAGMA quick_check',
                        severity: doctorReport.database.severity,
                        summary: doctorReport.database.summary,
                        details: doctorReport.database.ok ? [] : doctorReport.database.details
                      },
                      {
                        key: 'storage',
                        title: '私有数据目录与磁盘余量',
                        severity: doctorReport.storage.severity,
                        summary: doctorReport.storage.summary,
                        details: []
                      },
                      ...(doctorReport.searchIndex
                        ? [
                            {
                              key: 'searchIndex',
                              title: 'FTS5 全文索引健康度',
                              severity: doctorReport.searchIndex.severity,
                              summary: doctorReport.searchIndex.summary,
                              details: doctorReport.searchIndex.ok
                                ? []
                                : doctorReport.searchIndex.details
                            }
                          ]
                        : [])
                    ] as Array<{
                      key: string
                      title: string
                      severity: DoctorCheckSeverity
                      summary: string
                      details: string[]
                    }>
                  ).map((check) => {
                    const detailCounts = new Map<string, number>()
                    return (
                      <div key={check.key} className="doctor-check-item">
                        <div className="doctor-check-head">
                          <span
                            className={`doctor-dot is-${check.severity}`}
                            aria-hidden="true"
                          />
                          <strong>{check.title}</strong>
                        </div>
                        <div className="doctor-check-summary">{check.summary}</div>
                        {check.details.length > 0 && (
                          <ul className="doctor-issue-list">
                            {check.details.map((line) => {
                              const occ = (detailCounts.get(line) ?? 0) + 1
                              detailCounts.set(line, occ)
                              return <li key={`${check.key}:${line}:${occ}`}>{line}</li>
                            })}
                          </ul>
                        )}
                      </div>
                    )
                  })}
                </div>

                <div className="doctor-cli-list">
                  {(['agy', 'codex', 'workbuddy', 'git', 'svn'] as const).map((toolKey) => {
                    const item = doctorReport.cli[toolKey]
                    if (!item) return null
                    return (
                      <div key={toolKey} className="doctor-cli-row">
                        <span className={`doctor-dot is-${item.severity}`} aria-hidden="true" />
                        <strong className="doctor-cli-name">{item.name.toUpperCase()}</strong>
                        <span className="badge">
                          {item.version ?? (item.available ? '就绪' : '未就绪')}
                        </span>
                        {item.compatibility === 'outdated' && item.minRecommendedVersion && (
                          <span className="badge warn">
                            低于基线 &gt;= {item.minRecommendedVersion}
                          </span>
                        )}
                        <span className="doctor-cli-hint ellipsis" title={item.upgradeHint}>
                          升级参考：{item.upgradeHint}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </>
            ) : (
              <div className="doctor-empty-hint">
                {doctorLoading ? '正在执行零凭证环境自检…' : '点击「重新自检」生成本地环境诊断报告。'}
              </div>
            )}

            <DoctorDiagnosticZipControls
              isReadOnlyRemote={isReadOnlyRemote}
              disabledReason={caps.hostSettingsReason}
            />
          </div>
        )}
      </div>
    </>
  )
}
