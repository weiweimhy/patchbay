import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Trash2,
  X
} from 'lucide-react'
import type { GlobalPlugin, GlobalPluginState } from '@shared/types'
import { confirmAction } from '../../stores/dialogStore'
import { usePluginDockStore } from '../../stores/pluginDockStore'
import {
  derivePluginRailIndicator,
  isPluginManageFormDirty,
  matchIconPresetKey,
  PLUGIN_DOCK_DEFAULT_WIDTH,
  validatePluginEntryInput
} from '../../utils/pluginDockHelpers'
import { ModalShell } from '../ModalShell'
import type { WebviewStatusInfo } from './PluginWebviewSlot'
import {
  formatIndicatorLabel,
  formatStatusLabel,
  ICON_PRESET_KEYS,
  ICON_PRESETS,
  renderPluginIcon
} from './pluginIcons'

export interface PluginManageModalProps {
  open: boolean
  editingPluginId: string | null
  plugins: GlobalPlugin[]
  runtimeStates: Record<string, GlobalPluginState>
  webviewStatusById: Readonly<Record<string, WebviewStatusInfo>>
  autoHibernateMinutes: number | null
  dockWidth: number
  onClose: () => void
}

export const PluginManageModal: React.FC<PluginManageModalProps> = ({
  open,
  editingPluginId,
  plugins,
  runtimeStates,
  webviewStatusById,
  autoHibernateMinutes,
  dockWidth,
  onClose
}) => {
  const createPlugin = usePluginDockStore((s) => s.createPlugin)
  const updatePlugin = usePluginDockStore((s) => s.updatePlugin)
  const deletePlugin = usePluginDockStore((s) => s.deletePlugin)
  const reorderPlugins = usePluginDockStore((s) => s.reorderPlugins)
  const activatePlugin = usePluginDockStore((s) => s.activatePlugin)
  const hibernatePlugin = usePluginDockStore((s) => s.hibernatePlugin)
  const hibernateAllPlugins = usePluginDockStore((s) => s.hibernateAllPlugins)
  const pickHtmlFile = usePluginDockStore((s) => s.pickHtmlFile)
  const setAutoHibernateMinutes = usePluginDockStore((s) => s.setAutoHibernateMinutes)
  const setWidth = usePluginDockStore((s) => s.setWidth)

  const [formMode, setFormMode] = useState<'create' | 'edit'>('create')
  const [formTargetId, setFormTargetId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [icon, setIcon] = useState('plug')
  const [entryUrlOrPath, setEntryUrlOrPath] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [pinned, setPinned] = useState(true)
  const [activateOnSave, setActivateOnSave] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [idleSaving, setIdleSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [idleInput, setIdleInput] = useState(autoHibernateMinutes ? String(autoHibernateMinutes) : '')
  const [idleError, setIdleError] = useState<string | null>(null)
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null)

  const formBoxRef = useRef<HTMLFormElement | null>(null)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const settingsMsgTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const actionInFlightRef = useRef(false)

  const scrollToForm = useCallback(() => {
    window.requestAnimationFrame(() => {
      formBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      nameInputRef.current?.focus()
    })
  }, [])

  const startCreate = useCallback(() => {
    setFormMode('create')
    setFormTargetId(null)
    setName('')
    setIcon('plug')
    setEntryUrlOrPath('')
    setEnabled(true)
    setPinned(true)
    setActivateOnSave(true)
    setFormError(null)
  }, [])

  const startEdit = useCallback(
    (plugin: GlobalPlugin, shouldScroll = false) => {
      setFormMode('edit')
      setFormTargetId(plugin.id)
      setName(plugin.name)
      setIcon(plugin.icon || 'plug')
      setEntryUrlOrPath(plugin.entryUrlOrPath)
      setEnabled(plugin.enabled)
      setPinned(plugin.pinned)
      setFormError(null)
      if (shouldScroll) {
        scrollToForm()
      }
    },
    [scrollToForm]
  )

  const pluginsRef = useRef(plugins)
  pluginsRef.current = plugins

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (settingsMsgTimerRef.current) {
        clearTimeout(settingsMsgTimerRef.current)
        settingsMsgTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setSettingsMsg(null)
    setIdleError(null)
    if (editingPluginId) {
      const target = pluginsRef.current.find((p) => p.id === editingPluginId)
      if (target) {
        startEdit(target, true)
        return
      }
    }
    startCreate()
  }, [open, editingPluginId, startCreate, startEdit])

  useEffect(() => {
    if (!open) return
    setIdleInput(autoHibernateMinutes ? String(autoHibernateMinutes) : '')
    setIdleError(null)
  }, [open, autoHibernateMinutes])

  const entryValidation = useMemo(() => {
    if (!entryUrlOrPath.trim()) return null
    return validatePluginEntryInput(entryUrlOrPath)
  }, [entryUrlOrPath])

  const matchedPresetKey = useMemo(() => matchIconPresetKey(icon, ICON_PRESET_KEYS), [icon])

  const editingTarget = useMemo(
    () => (formMode === 'edit' && formTargetId ? plugins.find((p) => p.id === formTargetId) ?? null : null),
    [formMode, formTargetId, plugins]
  )

  // Sync external removal or row-button pin/enable toggles for the plugin currently being edited
  const prevEditingTargetRef = useRef<GlobalPlugin | null>(null)
  useEffect(() => {
    if (!open || formMode !== 'edit' || !formTargetId) {
      prevEditingTargetRef.current = null
      return
    }
    if (!editingTarget) {
      prevEditingTargetRef.current = null
      startCreate()
      return
    }
    const prev = prevEditingTargetRef.current
    if (prev && prev.id === editingTarget.id) {
      if (prev.enabled !== editingTarget.enabled) setEnabled(editingTarget.enabled)
      if (prev.pinned !== editingTarget.pinned) setPinned(editingTarget.pinned)
      if (prev.name !== editingTarget.name && name === prev.name) setName(editingTarget.name)
      if (prev.icon !== editingTarget.icon && icon === prev.icon) setIcon(editingTarget.icon || 'plug')
      if (
        prev.entryUrlOrPath !== editingTarget.entryUrlOrPath &&
        entryUrlOrPath === prev.entryUrlOrPath
      ) {
        setEntryUrlOrPath(editingTarget.entryUrlOrPath)
      }
    }
    prevEditingTargetRef.current = editingTarget
  }, [open, formMode, formTargetId, editingTarget, startCreate, name, icon, entryUrlOrPath])

  const isFormDirty = useMemo(
    () =>
      isPluginManageFormDirty(
        formMode,
        { name, icon, entryUrlOrPath, enabled, pinned, idleInput },
        editingTarget,
        autoHibernateMinutes
      ),
    [formMode, name, icon, entryUrlOrPath, enabled, pinned, idleInput, editingTarget, autoHibernateMinutes]
  )

  const handleRequestClose = useCallback(async () => {
    if (submitting || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      if (isFormDirty) {
        const discard = await confirmAction({
          title: '放弃未保存的插件更改？',
          message: '当前插件管理弹窗中有尚未保存的编辑内容或休眠策略更改，关闭后将丢失。',
          confirmLabel: '放弃并关闭',
          cancelLabel: '继续编辑',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
      }
      onClose()
    } finally {
      actionInFlightRef.current = false
    }
  }, [submitting, isFormDirty, onClose])

  if (!open) return null

  const sortedPlugins = [...plugins].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
  )
  const activeCount = Object.values(runtimeStates).filter((s) => s.status === 'active').length

  const handleBrowseHtml = async () => {
    if (submitting || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      const picked = await pickHtmlFile()
      if (!mountedRef.current) return
      if (picked) {
        setEntryUrlOrPath(picked)
        if (!name.trim()) {
          const base = picked.split(/[\\/]/).pop()?.replace(/\.html?$/i, '') ?? ''
          if (base) setName(base)
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
    }
  }

  const handleDeletePlugin = async (plugin: GlobalPlugin) => {
    if (submitting || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      const confirmed = await confirmAction({
        title: '删除全局插件',
        message: `确定删除全局插件「${plugin.name}」吗？`,
        details: [plugin.entryUrlOrPath, '删除后将立即释放其独立沙箱进程并移除配置。'],
        confirmLabel: '确认删除',
        tone: 'danger'
      })
      if (!confirmed || !mountedRef.current) return
      setFormError(null)
      await deletePlugin(plugin.id)
      if (!mountedRef.current) return
      if (formMode === 'edit' && formTargetId === plugin.id) {
        startCreate()
      }
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
    }
  }

  const handleWakePlugin = async (pluginId: string) => {
    if (submitting || actionInFlightRef.current) return
    actionInFlightRef.current = true
    try {
      if (isFormDirty) {
        const discard = await confirmAction({
          title: '放弃未保存的插件更改并唤醒？',
          message: '当前插件管理弹窗中有尚未保存的编辑内容或休眠策略更改，唤醒插件将关闭弹窗并丢失这些修改。',
          confirmLabel: '放弃并唤醒',
          cancelLabel: '继续编辑',
          tone: 'danger'
        })
        if (!discard || !mountedRef.current) return
      }
      setFormError(null)
      await activatePlugin(pluginId)
      if (mountedRef.current) {
        onClose()
      }
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
    }
  }

  const handleRowAction = async (fn: () => Promise<unknown>) => {
    if (submitting || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setFormError(null)
    try {
      await fn()
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting || actionInFlightRef.current) return
    setFormError(null)
    if (!name.trim()) {
      setFormError('请输入插件名称。')
      return
    }
    const validation = validatePluginEntryInput(entryUrlOrPath)
    if (!validation.valid) {
      setFormError(validation.error ?? '插件入口地址不合法。')
      return
    }

    actionInFlightRef.current = true
    setSubmitting(true)
    try {
      if (formMode === 'edit' && formTargetId) {
        await updatePlugin(formTargetId, {
          name: name.trim(),
          icon: icon.trim() || 'plug',
          entryUrlOrPath: entryUrlOrPath.trim(),
          enabled,
          pinned
        })
        if (mountedRef.current) startCreate()
      } else {
        await createPlugin(
          {
            name: name.trim(),
            icon: icon.trim() || 'plug',
            entryUrlOrPath: entryUrlOrPath.trim(),
            enabled,
            pinned
          },
          activateOnSave
        )
        if (mountedRef.current) startCreate()
      }
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setSubmitting(false)
      }
    }
  }

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (submitting || actionInFlightRef.current) return
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= sortedPlugins.length) return
    actionInFlightRef.current = true
    setFormError(null)
    try {
      const ids = sortedPlugins.map((p) => p.id)
      const [moved] = ids.splice(index, 1)
      ids.splice(targetIndex, 0, moved)
      await reorderPlugins(ids)
    } catch (err) {
      if (mountedRef.current) {
        setFormError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
    }
  }

  const showTimedSettingsMsg = (msg: string) => {
    if (settingsMsgTimerRef.current) {
      clearTimeout(settingsMsgTimerRef.current)
    }
    setSettingsMsg(msg)
    settingsMsgTimerRef.current = setTimeout(() => {
      settingsMsgTimerRef.current = null
      if (mountedRef.current) {
        setSettingsMsg(null)
      }
    }, 2800)
  }

  const handleSaveIdleSetting = async () => {
    if (submitting || idleSaving || actionInFlightRef.current) return
    setIdleError(null)
    const trimmed = idleInput.trim()
    let nextMinutes: number | null = null
    if (trimmed) {
      if (!/^\d+$/.test(trimmed)) {
        setIdleError('闲置自动休眠分钟数须为正整数（或留空禁用）。')
        return
      }
      const num = Number.parseInt(trimmed, 10)
      if (!Number.isFinite(num) || num < 1 || num > 1440) {
        setIdleError('闲置自动休眠分钟数须在 1–1440 分钟之间（或留空禁用）。')
        return
      }
      nextMinutes = num
    }
    actionInFlightRef.current = true
    setIdleSaving(true)
    try {
      await setAutoHibernateMinutes(nextMinutes)
      if (!mountedRef.current) return
      showTimedSettingsMsg(
        nextMinutes === null
          ? '已关闭后台闲置自动休眠'
          : `已保存：后台非聚焦插件闲置 ${nextMinutes} 分钟后自动休眠`
      )
    } catch (err) {
      if (mountedRef.current) {
        setIdleError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      actionInFlightRef.current = false
      if (mountedRef.current) {
        setIdleSaving(false)
      }
    }
  }

  return (
    <ModalShell
      open={open}
      onClose={() => void handleRequestClose()}
      busy={submitting}
      ariaLabel="全局插件栏管理"
      cardClassName="plugin-manage-modal"
      initialFocusRef={nameInputRef}
    >
      <div className="panel-header">
        <div className="plugin-manage-header-title">
          <Plug size={15} style={{ color: 'var(--accent)' }} />
          <strong>全局插件栏管理（跨项目永久常驻）</strong>
          <span className="badge">共 {sortedPlugins.length} 个 · 活跃 {activeCount}</span>
        </div>
        <button
          type="button"
          className="icon-btn"
          title="关闭 (Esc)"
          aria-label="关闭全局插件管理"
          disabled={submitting}
          onClick={() => void handleRequestClose()}
        >
          <X size={15} />
        </button>
      </div>

      <div className="modal-body">
        {/* Existing Plugins List */}
        <div>
          <div className="section-title">
            <span>已注册全局插件（可重排、固定、启停与休眠释放进程）</span>
            {formMode === 'edit' && (
              <button type="button" style={{ fontSize: 11 }} onClick={startCreate}>
                + 切回新建插件
              </button>
            )}
          </div>

          {sortedPlugins.length === 0 ? (
            <div className="plugin-empty-list">
              暂未配置全局插件。可在下方添加一个 <code>https://</code>、<code>http://localhost</code>{' '}
              工具页或本机 <code>.html</code> 面板，切换项目与会话时永不卸载重排。
            </div>
          ) : (
            <div className="plugin-manage-list">
              {sortedPlugins.map((plugin, idx) => {
                const st = runtimeStates[plugin.id]
                const wvStatus = webviewStatusById[plugin.id]
                const liveIndicator = derivePluginRailIndicator(st?.status, wvStatus)
                const isEditing = formMode === 'edit' && formTargetId === plugin.id
                return (
                  <div
                    key={plugin.id}
                    className={`plugin-manage-row ${isEditing ? 'editing' : ''} ${
                      !plugin.enabled ? 'disabled' : ''
                    }`}
                  >
                    <div className="plugin-manage-order">
                      <button
                        type="button"
                        className="ghost"
                        title="上移"
                        disabled={idx === 0}
                        onClick={() => void handleMove(idx, -1)}
                      >
                        <ChevronUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        title="下移"
                        disabled={idx === sortedPlugins.length - 1}
                        onClick={() => void handleMove(idx, 1)}
                      >
                        <ChevronDown size={13} />
                      </button>
                    </div>

                    <div className="plugin-manage-icon">{renderPluginIcon(plugin.icon, 16)}</div>

                    <div className="plugin-manage-meta">
                      <div className="plugin-manage-meta-head">
                        <strong>{plugin.name}</strong>
                        <span
                          className={`badge plugin-status-${liveIndicator}`}
                          title={wvStatus?.loadError ?? formatStatusLabel(st?.status)}
                        >
                          {wvStatus?.crashed ? '沙箱崩溃' : formatIndicatorLabel(liveIndicator)}
                        </span>
                        {!plugin.pinned && <span className="badge">未固定</span>}
                      </div>
                      <div className="plugin-manage-url" title={plugin.entryUrlOrPath}>
                        {plugin.entryUrlOrPath}
                      </div>
                    </div>

                    <div className="plugin-manage-actions">
                      {plugin.enabled &&
                        (st?.status === 'active' ? (
                          <button
                            type="button"
                            title="休眠并卸载 <webview> 释放进程"
                            disabled={submitting}
                            onClick={() => void handleRowAction(() => hibernatePlugin(plugin.id))}
                          >
                            休眠
                          </button>
                        ) : (
                          <button
                            type="button"
                            title="唤醒并打开插件"
                            disabled={submitting}
                            onClick={() => void handleWakePlugin(plugin.id)}
                          >
                            唤醒
                          </button>
                        ))}
                      <button
                        type="button"
                        title={plugin.pinned ? '取消固定到右侧栏' : '固定到右侧栏'}
                        disabled={submitting}
                        onClick={() =>
                          void handleRowAction(() => updatePlugin(plugin.id, { pinned: !plugin.pinned }))
                        }
                      >
                        {plugin.pinned ? <Pin size={13} /> : <PinOff size={13} />}
                      </button>
                      <button
                        type="button"
                        title={plugin.enabled ? '禁用插件' : '启用插件'}
                        disabled={submitting}
                        onClick={() =>
                          void handleRowAction(() =>
                            updatePlugin(plugin.id, { enabled: !plugin.enabled })
                          )
                        }
                      >
                        {plugin.enabled ? '禁用' : '启用'}
                      </button>
                      <button
                        type="button"
                        title="编辑插件"
                        disabled={submitting}
                        onClick={() => startEdit(plugin, true)}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className="danger"
                        title="删除插件"
                        disabled={submitting}
                        onClick={() => void handleDeletePlugin(plugin)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Add / Edit Plugin Form */}
        <form ref={formBoxRef} className="plugin-form-box" onSubmit={(e) => void handleSubmit(e)}>
          <div className="section-title">
            <span>{formMode === 'edit' ? '编辑全局插件' : '新增全局插件'}</span>
            <span style={{ fontWeight: 400, textTransform: 'none', color: 'var(--text-2)' }}>
              硬沙箱隔离：无 Node 权限 · 独立 Partition · 外链拦截
            </span>
          </div>

          {formError && (
            <div className="wf-error-banner">
              <span>{formError}</span>
              <button type="button" className="ghost" onClick={() => setFormError(null)}>
                <X size={13} />
              </button>
            </div>
          )}

          <div className="plugin-form-row-grid">
            <label className="switch-field">
              <span>插件名称</span>
              <input
                ref={nameInputRef}
                maxLength={64}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：API 调试台 / 文档速查 / 内部工单"
                disabled={submitting}
              />
            </label>
            <label className="switch-field">
              <span>图标（预设名或 Emoji）</span>
              <div className="plugin-icon-input-wrap">
                <span className="plugin-icon-live-preview" title="图标实时预览">
                  {renderPluginIcon(icon, 16)}
                </span>
                <input
                  maxLength={16}
                  value={icon}
                  onChange={(e) => setIcon(e.target.value)}
                  placeholder="plug / globe / 🔌"
                  disabled={submitting}
                />
              </div>
            </label>
          </div>

          <div className="plugin-icon-presets">
            {ICON_PRESETS.map((preset) => (
              <button
                key={preset.key}
                type="button"
                className={`plugin-icon-preset-btn ${matchedPresetKey === preset.key ? 'active' : ''}`}
                title={`${preset.label} (${preset.key})`}
                onClick={() => setIcon(preset.key)}
              >
                {preset.render(14)}
              </button>
            ))}
          </div>

          <label className="switch-field">
            <span>入口地址（仅允许 https://、http://localhost、http://127.0.0.1 或本机 .html/.htm）</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className={entryValidation && !entryValidation.valid ? 'input-invalid' : undefined}
                style={{ flex: 1, fontFamily: 'var(--mono)' }}
                value={entryUrlOrPath}
                onChange={(e) => setEntryUrlOrPath(e.target.value)}
                placeholder="https://example.com 或 http://localhost:3000 或 D:\tools\panel.html"
                disabled={submitting}
              />
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleBrowseHtml()}
                title="选择本机 .html / .htm 入口文件"
              >
                <FolderOpen size={13} />
                浏览 HTML...
              </button>
            </div>
            {entryValidation && (
              <div
                className={`plugin-entry-validation ${entryValidation.valid ? 'valid' : 'invalid'}`}
              >
                {entryValidation.valid ? (
                  <>
                    <CheckCircle2 size={12} />
                    <span>{entryValidation.hint}</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle size={12} />
                    <span>{entryValidation.error}</span>
                  </>
                )}
              </div>
            )}
          </label>

          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                disabled={submitting}
              />
              启用插件
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                disabled={submitting}
              />
              固定在最右侧图标栏
            </label>
            {formMode === 'create' && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={activateOnSave}
                  onChange={(e) => setActivateOnSave(e.target.checked)}
                  disabled={submitting || !enabled}
                />
                添加后立即唤醒打开
              </label>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            {formMode === 'edit' && (
              <button type="button" disabled={submitting} onClick={startCreate}>
                取消编辑
              </button>
            )}
            <button
              type="submit"
              className="primary"
              disabled={submitting || Boolean(entryValidation && !entryValidation.valid)}
            >
              {submitting ? '保存中...' : formMode === 'edit' ? '保存插件修改' : '添加全局插件'}
            </button>
          </div>
        </form>

        {/* Dock Memory & Layout Settings */}
        <div className="plugin-dock-prefs">
          <div className="section-title">
            <span>Dock 宽度记忆与内存休眠策略</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span>闲置自动休眠（分钟）：</span>
              <input
                type="number"
                min={1}
                max={1440}
                step={1}
                className={idleError ? 'input-invalid' : undefined}
                style={{ width: 92, fontFamily: 'var(--mono)' }}
                value={idleInput}
                onChange={(e) => {
                  setIdleInput(e.target.value)
                  if (idleError) setIdleError(null)
                }}
                placeholder="留空禁用"
              />
            </label>
            <button
              type="button"
              disabled={submitting || idleSaving}
              onClick={() => void handleSaveIdleSetting()}
            >
              {idleSaving ? '保存中...' : '保存休眠策略'}
            </button>
            <button
              type="button"
              disabled={submitting || activeCount === 0}
              onClick={() => void handleRowAction(() => hibernateAllPlugins(false))}
            >
              一键休眠全部（{activeCount}）
            </button>
            <button
              type="button"
              disabled={submitting || dockWidth === PLUGIN_DOCK_DEFAULT_WIDTH}
              onClick={() => void handleRowAction(() => setWidth(PLUGIN_DOCK_DEFAULT_WIDTH, true))}
            >
              重置宽度（当前 {dockWidth}px）
            </button>
          </div>
          {idleError && (
            <div className="plugin-prefs-feedback error" role="alert">
              <AlertTriangle size={12} />
              <span>{idleError}</span>
            </div>
          )}
          {settingsMsg && !idleError && (
            <div className="plugin-prefs-feedback success">
              <CheckCircle2 size={12} />
              <span>{settingsMsg}</span>
            </div>
          )}
        </div>
      </div>
    </ModalShell>
  )
}
