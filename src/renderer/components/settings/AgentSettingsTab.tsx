import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clock, FolderSync, Plus, ShieldCheck, Trash2 } from 'lucide-react'
import type { EngineId, UnifiedMode } from '@shared/events'
import type { ApprovalRuleKind, ApprovalRuleMatchType } from '@shared/types'
import { useChatStore } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { collectKnownModelsForEngine } from '../../utils/homeStageHelpers'
import {
  MAX_WATCHDOG_STALL_SECONDS,
  MIN_WATCHDOG_STALL_SECONDS
} from '../../utils/settingsHelpers'
import { RelocateProjectModal } from '../RelocateProjectModal'
import { useSettingsDraft } from './SettingsDraftContext'

export const AgentSettingsTab: React.FC = () => {
  const {
    settings,
    projects,
    sessions,
    probe,
    settingsOpen,
    settingsFocusProjectId,
    clearSettingsFocusProjectId,
    updateProject,
    caps,
    isReadOnlyRemote,
    draft,
    setDraftField,
    watchdogCheck,
    effectiveProjectDefaultId,
    selectedProjectForDefaults,
    projectDefaultsDraft,
    setProjectDefaultTargetId,
    patchProjectDefaultsDraft,
    isProjectDefaultsDirty,
    syncSettingsFromCore,
    resetRevision,
    sectionClass
  } = useSettingsDraft()

  const modelsBySession = useChatStore((s) => s.modelsBySession)
  const modelsByEngine = useChatStore((s) => s.modelsByEngine)
  const loadEngineModels = useChatStore((s) => s.loadEngineModels)

  const { defaultEngine, defaultModel, defaultMode, watchdogEnabled, watchdogStallSeconds } = draft
  const {
    engine: projectDefaultEngine,
    model: projectDefaultModel,
    mode: projectDefaultMode
  } = projectDefaultsDraft

  // Local UI state for project defaults save action
  const [savingProjectDefaults, setSavingProjectDefaults] = useState(false)
  const [relocateModalOpen, setRelocateModalOpen] = useState(false)
  const [projectDefaultsFeedback, setProjectDefaultsFeedback] = useState<{
    ok: boolean
    text: string
  } | null>(null)
  const projectDefaultsSectionRef = useRef<HTMLDivElement | null>(null)
  const projectDefaultsInFlightRef = useRef(false)

  // Local UI state for approval whitelist rule form
  const [ruleDraftProjectId, setRuleDraftProjectId] = useState('')
  const [ruleDraftKind, setRuleDraftKind] = useState<ApprovalRuleKind>('file')
  const [ruleDraftMatchType, setRuleDraftMatchType] = useState<ApprovalRuleMatchType>('prefix')
  const [ruleDraftPattern, setRuleDraftPattern] = useState('')
  const [ruleMutating, setRuleMutating] = useState(false)
  const [ruleFeedback, setRuleFeedback] = useState<{ ok: boolean; text: string } | null>(null)
  const ruleActionInFlightRef = useRef(false)
  const ruleComposingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setRuleFeedback(null)
    setProjectDefaultsFeedback(null)
  }, [resetRevision])

  useEffect(() => {
    if (!settingsOpen || !settingsFocusProjectId) return
    if (projects.some((p) => p.id === settingsFocusProjectId)) {
      setProjectDefaultTargetId(settingsFocusProjectId)
      setProjectDefaultsFeedback(null)
    }
    clearSettingsFocusProjectId()
    requestAnimationFrame(() => {
      projectDefaultsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }, [
    settingsOpen,
    settingsFocusProjectId,
    projects,
    setProjectDefaultTargetId,
    clearSettingsFocusProjectId
  ])

  useEffect(() => {
    if (!settingsOpen) return
    void loadEngineModels(defaultEngine)
    void loadEngineModels(projectDefaultEngine)
  }, [settingsOpen, defaultEngine, projectDefaultEngine, loadEngineModels])

  const globalKnownModels = useMemo(
    () => collectKnownModelsForEngine(defaultEngine, sessions, modelsBySession, modelsByEngine),
    [defaultEngine, sessions, modelsBySession, modelsByEngine]
  )

  const projectKnownModels = useMemo(
    () =>
      collectKnownModelsForEngine(projectDefaultEngine, sessions, modelsBySession, modelsByEngine),
    [projectDefaultEngine, sessions, modelsBySession, modelsByEngine]
  )

  const handleSaveProjectDefaults = useCallback(async () => {
    if (
      !selectedProjectForDefaults ||
      isReadOnlyRemote ||
      savingProjectDefaults ||
      projectDefaultsInFlightRef.current
    ) {
      return
    }
    projectDefaultsInFlightRef.current = true
    setSavingProjectDefaults(true)
    setProjectDefaultsFeedback(null)
    try {
      await updateProject(selectedProjectForDefaults.id, {
        defaultEngine: projectDefaultEngine,
        defaultModel: projectDefaultModel.trim() || null,
        defaultMode: projectDefaultMode === 'inherit' ? null : projectDefaultMode
      })
      if (!mountedRef.current) return
      setProjectDefaultsFeedback({
        ok: true,
        text: `已保存「${selectedProjectForDefaults.name}」默认会话配置`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setProjectDefaultsFeedback({
        ok: false,
        text: `保存项目默认配置失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      projectDefaultsInFlightRef.current = false
      if (mountedRef.current) {
        setSavingProjectDefaults(false)
      }
    }
  }, [
    selectedProjectForDefaults,
    isReadOnlyRemote,
    savingProjectDefaults,
    updateProject,
    projectDefaultEngine,
    projectDefaultModel,
    projectDefaultMode
  ])

  const effectiveRuleProjectId = useMemo(() => {
    if (ruleDraftProjectId && projects.some((p) => p.id === ruleDraftProjectId)) {
      return ruleDraftProjectId
    }
    return projects[0]?.id ?? ''
  }, [ruleDraftProjectId, projects])

  const projectApprovalRuleGroups = useMemo(() => {
    const map = settings?.approvalRulesByProject ?? {}
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]))
    return Object.entries(map)
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([projectId, rules]) => ({
        projectId,
        projectName: projectNameById.get(projectId) ?? `项目 (${projectId.slice(0, 8)})`,
        rules
      }))
  }, [settings?.approvalRulesByProject, projects])

  const totalProjectApprovalRules = useMemo(
    () => projectApprovalRuleGroups.reduce((sum, g) => sum + g.rules.length, 0),
    [projectApprovalRuleGroups]
  )

  const handleAddProjectApprovalRule = useCallback(async () => {
    if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
    const targetProjectId = effectiveRuleProjectId
    const pattern = ruleDraftPattern.trim()
    if (!targetProjectId) {
      setRuleFeedback({ ok: false, text: '请先在左侧添加至少一个本地项目。' })
      return
    }
    if (!pattern) {
      setRuleFeedback({ ok: false, text: '请输入要加白的命令或路径匹配模式。' })
      return
    }
    ruleActionInFlightRef.current = true
    setRuleMutating(true)
    setRuleFeedback(null)
    try {
      const created = await transport.addApprovalRule({
        scope: 'project',
        projectId: targetProjectId,
        kind: ruleDraftKind,
        matchType: ruleDraftMatchType,
        pattern
      })
      await syncSettingsFromCore()
      if (!mountedRef.current) return
      setRuleDraftPattern('')
      setRuleFeedback({
        ok: true,
        text: `已添加项目白名单规则：${created.pattern}`
      })
    } catch (err) {
      if (!mountedRef.current) return
      setRuleFeedback({
        ok: false,
        text: err instanceof Error ? err.message : String(err)
      })
    } finally {
      ruleActionInFlightRef.current = false
      if (mountedRef.current) {
        setRuleMutating(false)
      }
    }
  }, [
    isReadOnlyRemote,
    ruleMutating,
    effectiveRuleProjectId,
    ruleDraftPattern,
    ruleDraftKind,
    ruleDraftMatchType,
    syncSettingsFromCore
  ])

  const handleRemoveProjectApprovalRule = useCallback(
    async (projectId: string, ruleId: string) => {
      if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
      ruleActionInFlightRef.current = true
      setRuleMutating(true)
      setRuleFeedback(null)
      try {
        await transport.removeApprovalRule({ scope: 'project', projectId, ruleId })
        await syncSettingsFromCore()
        if (!mountedRef.current) return
        setRuleFeedback({ ok: true, text: '已移除审批白名单规则' })
      } catch (err) {
        if (!mountedRef.current) return
        setRuleFeedback({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        ruleActionInFlightRef.current = false
        if (mountedRef.current) {
          setRuleMutating(false)
        }
      }
    },
    [isReadOnlyRemote, ruleMutating, syncSettingsFromCore]
  )

  const handleClearProjectApprovalRules = useCallback(
    async (projectId: string, projectName: string, count: number) => {
      if (isReadOnlyRemote || ruleMutating || ruleActionInFlightRef.current) return
      ruleActionInFlightRef.current = true
      try {
        const confirmed = await confirmAction({
          title: `清空「${projectName}」的审批白名单？`,
          message: `确定清空该项目下全部 ${count} 条持久化审批白名单规则吗？清空后后续写入或命令将重新弹出人工审批。`,
          confirmLabel: '确认清空',
          tone: 'danger'
        })
        if (!confirmed || !mountedRef.current) return
        setRuleMutating(true)
        setRuleFeedback(null)
        await transport.removeApprovalRule({ scope: 'project', projectId, ruleId: '*' })
        await syncSettingsFromCore()
        if (!mountedRef.current) return
        setRuleFeedback({ ok: true, text: `已清空「${projectName}」的全部审批白名单规则` })
      } catch (err) {
        if (!mountedRef.current) return
        setRuleFeedback({
          ok: false,
          text: err instanceof Error ? err.message : String(err)
        })
      } finally {
        ruleActionInFlightRef.current = false
        if (mountedRef.current) {
          setRuleMutating(false)
        }
      }
    },
    [isReadOnlyRemote, ruleMutating, syncSettingsFromCore]
  )

  return (
    <>
      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
      <div
        className={sectionClass('section-agent-defaults')}
        data-settings-section="section-agent-defaults"
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">新建会话全局默认（引擎 · 模型 · 权限模式）</h3>
            <p className="settings-section-desc">
              未在项目级单独覆盖时，新建会话将默认采用此处指定的 Agent 引擎、模型与安全档位。
            </p>
          </div>
        </div>

        <div className="ide-settings-box">
          <div className="settings-two-col">
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>默认 Agent 引擎</span>
              <select
                aria-label="新建会话默认 Agent 引擎"
                value={defaultEngine}
                onChange={(e) => setDraftField('defaultEngine', e.target.value as EngineId)}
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
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>默认权限安全档位</span>
              <select
                aria-label="新建会话默认权限安全档位"
                value={defaultMode}
                onChange={(e) => setDraftField('defaultMode', e.target.value as UnifiedMode)}
              >
                <option value="read-only">只读模式（严禁写文件与执行变更）</option>
                <option value="approve-edits">审批模式（推荐 · 写操作需人工确认）</option>
                <option value="auto">自动模式（信任工作区自动执行）</option>
                <option value="turbo">完全权限（高风险 · 无沙箱跳过全部审批）</option>
              </select>
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
              全局默认模型 ID（留空使用 CLI 默认）
            </span>
            <input
              aria-label="全局新建会话默认模型 ID"
              list="settings-global-default-models"
              style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
              placeholder={
                defaultEngine === 'agy'
                  ? '留空使用 Antigravity CLI 默认模型'
                  : defaultEngine === 'codex'
                    ? '留空使用 Codex CLI 默认模型'
                    : '留空使用 WorkBuddy CLI 默认模型'
              }
              value={defaultModel}
              onChange={(e) => setDraftField('defaultModel', e.target.value)}
            />
            <datalist id="settings-global-default-models">
              {globalKnownModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? m.label : m.id}
                </option>
              ))}
            </datalist>
          </label>
        </div>
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-project-defaults')}
        data-settings-section="section-project-defaults"
        ref={projectDefaultsSectionRef}
      >
        <div className="ide-settings-box">
          <div className="section-title" style={{ marginBottom: 0 }}>
            <span>项目默认会话配置（一键新建时生效）</span>
          </div>
          <p className="settings-section-desc" style={{ margin: 0 }}>
            点击左侧栏项目或分组的 <code>+</code> 时将直接按项目默认引擎、模型与模式一键创建会话；模型留空或模式选「继承全局」时回退上方全局设置。创建会话后仍可在输入框底部随时修改。
          </p>
          {projects.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
              尚未添加项目。添加项目后可在这里为每个项目单独指定默认引擎、模型与权限模式。
            </div>
          ) : (
            <>
              <div className="settings-two-col">
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>目标项目</span>
                  <select
                    aria-label="选择要配置默认值的项目"
                    value={effectiveProjectDefaultId}
                    onChange={(e) => {
                      setProjectDefaultTargetId(e.target.value)
                      setProjectDefaultsFeedback(null)
                    }}
                  >
                    {projects.map((proj) => (
                      <option key={proj.id} value={proj.id}>
                        {proj.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>项目默认引擎</span>
                  <select
                    aria-label="项目默认 Agent 引擎"
                    value={projectDefaultEngine}
                    onChange={(e) => {
                      patchProjectDefaultsDraft({ engine: e.target.value as EngineId })
                      setProjectDefaultsFeedback(null)
                    }}
                  >
                    <option value="agy">Antigravity (agy)</option>
                    <option value="codex">OpenAI Codex (codex)</option>
                    <option value="workbuddy">WorkBuddy (codebuddy)</option>
                  </select>
                </label>
              </div>
              {selectedProjectForDefaults && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '7px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-2)',
                    border: '1px solid var(--border-subtle)'
                  }}
                >
                  <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      项目目录路径
                      {selectedProjectForDefaults.rootPathMissing && (
                        <strong style={{ color: 'var(--red)', marginLeft: 6 }}>（目录不存在）</strong>
                      )}
                    </span>
                    <span
                      className="ellipsis"
                      title={selectedProjectForDefaults.rootPath}
                      style={{
                        fontFamily: 'var(--mono)',
                        fontSize: 12,
                        color: selectedProjectForDefaults.rootPathMissing
                          ? 'var(--red)'
                          : 'var(--text-1)'
                      }}
                    >
                      {selectedProjectForDefaults.rootPath}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={isReadOnlyRemote || !caps.canManageHostProjects}
                    title={caps.hostProjectsReason ?? '修改项目绑定的本地目录路径'}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      flexShrink: 0
                    }}
                    onClick={() => setRelocateModalOpen(true)}
                  >
                    <FolderSync size={13} />
                    <span>
                      {selectedProjectForDefaults.rootPathMissing ? '重新定位…' : '更改路径…'}
                    </span>
                  </button>
                </div>
              )}
              <div className="settings-two-col">
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                    项目默认模型 ID（留空继承全局/CLI 默认）
                  </span>
                  <input
                    aria-label="项目默认模型 ID"
                    list="settings-project-default-models"
                    style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                    placeholder={
                      projectDefaultEngine === defaultEngine && defaultModel.trim()
                        ? `留空继承全局：${defaultModel.trim()}`
                        : `留空使用 ${
                            projectDefaultEngine === 'agy'
                              ? 'AGY'
                              : projectDefaultEngine === 'codex'
                                ? 'Codex'
                                : 'WorkBuddy'
                          } CLI 默认`
                    }
                    value={projectDefaultModel}
                    onChange={(e) => {
                      patchProjectDefaultsDraft({ model: e.target.value })
                      setProjectDefaultsFeedback(null)
                    }}
                  />
                  <datalist id="settings-project-default-models">
                    {projectKnownModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label && m.label !== m.id ? m.label : m.id}
                      </option>
                    ))}
                  </datalist>
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-1)' }}>项目默认权限模式</span>
                  <select
                    aria-label="项目默认权限模式"
                    value={projectDefaultMode}
                    onChange={(e) => {
                      patchProjectDefaultsDraft({
                        mode: e.target.value as 'inherit' | UnifiedMode
                      })
                      setProjectDefaultsFeedback(null)
                    }}
                  >
                    <option value="inherit">
                      继承全局（当前：
                      {defaultMode === 'read-only'
                        ? '只读'
                        : defaultMode === 'auto'
                          ? '自动'
                          : defaultMode === 'turbo'
                            ? '完全权限'
                            : '审批'}
                      ）
                    </option>
                    <option value="read-only">只读模式</option>
                    <option value="approve-edits">审批模式</option>
                    <option value="auto">自动模式</option>
                    <option value="turbo">完全权限（无沙箱 · 免审批）</option>
                  </select>
                </label>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button
                  type="button"
                  className={isProjectDefaultsDirty ? 'primary' : undefined}
                  disabled={
                    isReadOnlyRemote ||
                    savingProjectDefaults ||
                    !selectedProjectForDefaults ||
                    !isProjectDefaultsDirty
                  }
                  onClick={() => void handleSaveProjectDefaults()}
                >
                  {savingProjectDefaults ? '保存中…' : '保存此项目默认配置'}
                </button>
                {projectDefaultsFeedback && (
                  <span
                    style={{
                      fontSize: 12,
                      color: projectDefaultsFeedback.ok ? 'var(--green)' : 'var(--red)'
                    }}
                  >
                    {projectDefaultsFeedback.text}
                  </span>
                )}
              </div>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  marginTop: 4,
                  borderTop: '1px solid var(--border-subtle)',
                  paddingTop: 8
                }}
              >
                {projects.map((proj) => {
                  const active = proj.id === effectiveProjectDefaultId
                  const modeText =
                    proj.defaultMode === 'read-only'
                      ? '只读'
                      : proj.defaultMode === 'approve-edits'
                        ? '审批'
                        : proj.defaultMode === 'auto'
                          ? '自动'
                          : proj.defaultMode === 'turbo'
                            ? '完全权限'
                            : '继承全局'
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => {
                        setProjectDefaultTargetId(proj.id)
                        setProjectDefaultsFeedback(null)
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: active ? 'var(--bg-2)' : 'transparent',
                        border: active
                          ? '1px solid var(--border-strong)'
                          : '1px solid transparent',
                        textAlign: 'left',
                        fontSize: 12
                      }}
                    >
                      <span className="ellipsis" style={{ fontWeight: active ? 600 : 400 }}>
                        {proj.name}
                        {proj.rootPathMissing && (
                          <span style={{ color: 'var(--red)', marginLeft: 6, fontSize: 11 }}>
                            (路径失效)
                          </span>
                        )}
                      </span>
                      <span
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          flexShrink: 0,
                          color: 'var(--text-2)',
                          fontFamily: 'var(--mono)',
                          fontSize: 11
                        }}
                      >
                        <span className="badge">{proj.defaultEngine.toUpperCase()}</span>
                        <span>{proj.defaultModel ?? '继承模型'}</span>
                        <span>·</span>
                        <span>{modeText}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="settings-divider" />

      <div className={sectionClass('section-watchdog')} data-settings-section="section-watchdog">
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">Thinking 假死看门狗</h3>
            <p className="settings-section-desc">
              监控运行中回合的流式输出、思考与工具心跳；审批等待期间自动暂停计时，有工具正在执行时自动放宽静默阈值（至少 5 分钟），超时无新事件时在中栏弹出非阻塞告警条并提供继续等待、强制中止或一键恢复。
            </p>
          </div>
        </div>

        <div className="ide-settings-box watchdog-settings-box">
          <div className="settings-two-col">
            <label className="desktop-guard-check-row" style={{ alignSelf: 'center' }}>
              <input
                type="checkbox"
                checked={watchdogEnabled}
                onChange={(e) => setDraftField('watchdogEnabled', e.target.checked)}
              />
              <Clock size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                启用流式心跳假死看门狗
              </span>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                静默告警阈值（秒，范围 {MIN_WATCHDOG_STALL_SECONDS}–{MAX_WATCHDOG_STALL_SECONDS}）
              </span>
              <input
                type="number"
                min={MIN_WATCHDOG_STALL_SECONDS}
                max={MAX_WATCHDOG_STALL_SECONDS}
                step={10}
                disabled={!watchdogEnabled}
                aria-label="看门狗静默告警阈值（秒）"
                value={watchdogStallSeconds}
                onChange={(e) => setDraftField('watchdogStallSeconds', e.target.value)}
              />
            </label>
          </div>
          {!watchdogCheck.valid && (
            <div className="settings-inline-notice error">
              <AlertTriangle size={13} />
              <span>{watchdogCheck.error}</span>
            </div>
          )}
        </div>
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-approval-rules')}
        data-settings-section="section-approval-rules"
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">审批白名单规则</h3>
            <p className="settings-section-desc">
              管理按项目持久化的自动放行规则（会话级规则随会话关闭自动释放）；破坏性命令、Git/SVN 远端写、提权、路径穿越及凭据路径受不可绕过硬拦截保护，远端模式始终强制人工审批。
            </p>
          </div>
          <span className="badge">
            <ShieldCheck size={11} />
            {totalProjectApprovalRules} 条项目规则
          </span>
        </div>

        <div className="ide-settings-box approval-rules-box">
          <div className="approval-rules-guard-note">
            <ShieldCheck size={13} style={{ color: 'var(--green)', flexShrink: 0 }} />
            <span>
              高危硬拦截始终生效：<code>rm -rf</code> / <code>Remove-Item -Recurse</code> /{' '}
              <code>git push</code> / <code>git reset --hard</code> / <code>curl | sh</code> /{' '}
              <code>sudo</code> / <code>.env</code> / <code>.ssh</code> / <code>auth.json</code>{' '}
              等请求永远不会自动放行。
            </span>
          </div>

          {projects.length > 0 && (
            <div className="approval-rules-add-row">
              <select
                aria-label="选择规则归属项目"
                value={effectiveRuleProjectId}
                disabled={isReadOnlyRemote || ruleMutating}
                onChange={(e) => setRuleDraftProjectId(e.target.value)}
              >
                {projects.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="选择审批规则类型"
                value={ruleDraftKind}
                disabled={isReadOnlyRemote || ruleMutating}
                onChange={(e) => setRuleDraftKind(e.target.value as ApprovalRuleKind)}
              >
                <option value="file">文件修改</option>
                <option value="command">命令执行</option>
              </select>
              <select
                aria-label="选择匹配方式"
                value={ruleDraftMatchType}
                disabled={isReadOnlyRemote || ruleMutating}
                onChange={(e) => setRuleDraftMatchType(e.target.value as ApprovalRuleMatchType)}
              >
                <option value="prefix">前缀匹配</option>
                <option value="exact">精确匹配</option>
              </select>
              <input
                style={{ flex: 1, minWidth: 160, fontFamily: 'var(--mono)', fontSize: 12 }}
                placeholder={
                  ruleDraftKind === 'file'
                    ? '如 src/renderer 或 package.json'
                    : '如 npm run test:run 或 git status'
                }
                value={ruleDraftPattern}
                disabled={isReadOnlyRemote || ruleMutating}
                onChange={(e) => setRuleDraftPattern(e.target.value)}
                onCompositionStart={() => {
                  ruleComposingRef.current = true
                }}
                onCompositionEnd={() => {
                  ruleComposingRef.current = false
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || ruleComposingRef.current) {
                    return
                  }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleAddProjectApprovalRule()
                  }
                }}
              />
              <button
                type="button"
                disabled={isReadOnlyRemote || ruleMutating || !ruleDraftPattern.trim()}
                onClick={() => void handleAddProjectApprovalRule()}
              >
                <Plus size={12} />
                添加规则
              </button>
            </div>
          )}

          {ruleFeedback && (
            <div
              className={`settings-inline-notice ${ruleFeedback.ok ? 'ok' : 'error'}`}
              role={ruleFeedback.ok ? 'status' : 'alert'}
            >
              {ruleFeedback.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
              <span>{ruleFeedback.text}</span>
            </div>
          )}

          {projectApprovalRuleGroups.length === 0 ? (
            <div className="approval-rules-empty">
              暂无项目级审批白名单规则。可在非高危审批卡片上点击「本项目允许此类」快捷加入，或在上方手动添加。
            </div>
          ) : (
            <div className="approval-rules-groups">
              {projectApprovalRuleGroups.map((group) => (
                <div key={group.projectId} className="approval-rules-group">
                  <div className="approval-rules-group-head">
                    <strong className="ellipsis">{group.projectName}</strong>
                    <span className="badge">{group.rules.length} 条</span>
                    <button
                      type="button"
                      className="ghost approval-rules-clear-btn"
                      disabled={isReadOnlyRemote || ruleMutating}
                      onClick={() =>
                        void handleClearProjectApprovalRules(
                          group.projectId,
                          group.projectName,
                          group.rules.length
                        )
                      }
                    >
                      <Trash2 size={11} />
                      清空
                    </button>
                  </div>
                  <div className="approval-rules-list">
                    {group.rules.map((rule) => (
                      <div key={rule.id} className="approval-rule-item">
                        <span className={`badge approval-rule-kind-${rule.kind}`}>
                          {rule.kind === 'command' ? '命令' : '文件'}
                        </span>
                        <span className="badge">
                          {rule.matchType === 'exact' ? '精确' : '前缀'}
                        </span>
                        <code className="approval-rule-pattern ellipsis" title={rule.pattern}>
                          {rule.pattern}
                        </code>
                        {rule.label && (
                          <span className="approval-rule-label ellipsis" title={rule.label}>
                            {rule.label}
                          </span>
                        )}
                        <button
                          type="button"
                          className="ghost danger-icon-btn"
                          title="移除此白名单规则"
                          aria-label={`移除审批白名单规则 ${rule.pattern}`}
                          disabled={isReadOnlyRemote || ruleMutating}
                          onClick={() =>
                            void handleRemoveProjectApprovalRule(group.projectId, rule.id)
                          }
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      </fieldset>
      <RelocateProjectModal
        open={relocateModalOpen && Boolean(selectedProjectForDefaults)}
        project={selectedProjectForDefaults}
        sessions={sessions}
        onClose={() => setRelocateModalOpen(false)}
        onRelocated={(res) => {
          setProjectDefaultsFeedback({
            ok: true,
            text: `已将「${res.project.name}」路径更新为 ${res.project.rootPath}`
          })
        }}
      />
    </>
  )
}
