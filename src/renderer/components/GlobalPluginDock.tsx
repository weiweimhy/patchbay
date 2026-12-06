import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Code2,
  Compass,
  Database,
  FileCode2,
  FolderOpen,
  Globe,
  GripVertical,
  LayoutGrid,
  MessageSquare,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plug,
  Plus,
  RotateCw,
  Settings2,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import type { GlobalPlugin, GlobalPluginState } from '@shared/types'
import { useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import type { ElectronWebviewElement, WebviewDidFailLoadEvent } from '../types/webview'
import {
  clampPluginDockWidth,
  getMountedWebviewEntries,
  getVisibleRailPlugins,
  PLUGIN_DOCK_DEFAULT_WIDTH,
  reorderPluginIds
} from '../utils/pluginDockHelpers'

interface IconPreset {
  key: string
  label: string
  render: (size: number) => React.ReactNode
}

const ICON_PRESETS: IconPreset[] = [
  { key: 'plug', label: '插件', render: (s) => <Plug size={s} /> },
  { key: 'globe', label: '网页', render: (s) => <Globe size={s} /> },
  { key: 'terminal', label: '终端', render: (s) => <Terminal size={s} /> },
  { key: 'book', label: '文档', render: (s) => <BookOpen size={s} /> },
  { key: 'wrench', label: '工具', render: (s) => <Wrench size={s} /> },
  { key: 'bot', label: '助手', render: (s) => <Bot size={s} /> },
  { key: 'database', label: '数据', render: (s) => <Database size={s} /> },
  { key: 'code', label: '代码', render: (s) => <Code2 size={s} /> },
  { key: 'file', label: 'HTML', render: (s) => <FileCode2 size={s} /> },
  { key: 'sparkles', label: 'AI', render: (s) => <Sparkles size={s} /> },
  { key: 'layout', label: '看板', render: (s) => <LayoutGrid size={s} /> },
  { key: 'compass', label: '导航', render: (s) => <Compass size={s} /> },
  { key: 'message', label: '消息', render: (s) => <MessageSquare size={s} /> },
  { key: 'shield', label: '安全', render: (s) => <Shield size={s} /> }
]

const ICON_PRESET_MAP = new Map(ICON_PRESETS.map((p) => [p.key, p]))

function renderPluginIcon(icon: string, size = 16): React.ReactNode {
  const key = (icon || 'plug').trim().toLowerCase()
  const preset = ICON_PRESET_MAP.get(key)
  if (preset) return preset.render(size)
  const label = icon.trim().slice(0, 2) || 'P'
  return <span className="plugin-custom-icon">{label}</span>
}

function formatStatusLabel(status?: GlobalPluginState['status']): string {
  if (status === 'active') return '运行中'
  if (status === 'disabled') return '已禁用'
  return '已休眠'
}

interface WebviewStatusInfo {
  loading: boolean
  loadError: string | null
}

interface PluginWebviewSlotProps {
  plugin: GlobalPlugin
  state: GlobalPluginState
  isVisible: boolean
  onRegisterRef: (pluginId: string, el: ElectronWebviewElement | null) => void
  onStatusChange: (pluginId: string, info: WebviewStatusInfo) => void
  onHibernate: (pluginId: string) => void
}

const PluginWebviewSlot: React.FC<PluginWebviewSlotProps> = React.memo(
  ({ plugin, state, isVisible, onRegisterRef, onStatusChange, onHibernate }) => {
    const webviewRef = useRef<ElectronWebviewElement | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [loading, setLoading] = useState(true)

    const setElRef = useCallback(
      (node: ElectronWebviewElement | null) => {
        webviewRef.current = node
        onRegisterRef(plugin.id, node)
      },
      [plugin.id, onRegisterRef]
    )

    useEffect(() => {
      const el = webviewRef.current
      if (!el) return

      const handleStart = () => {
        setLoading(true)
        setLoadError(null)
        onStatusChange(plugin.id, { loading: true, loadError: null })
      }
      const handleStop = () => {
        setLoading(false)
        onStatusChange(plugin.id, { loading: false, loadError: null })
      }
      const handleFail = (evt: Event) => {
        const failEvt = evt as WebviewDidFailLoadEvent
        // ERR_ABORTED (-3) happens normally on redirects/navigations; ignore it
        if (failEvt.errorCode === -3 || failEvt.isMainFrame === false) return
        const msg = `加载失败 (${failEvt.errorCode ?? 'ERR'}): ${failEvt.errorDescription || '无法访问目标页面'}`
        setLoading(false)
        setLoadError(msg)
        onStatusChange(plugin.id, { loading: false, loadError: msg })
      }
      const handleCrashed = () => {
        const msg = '插件独立进程已异常退出，可点击重载或休眠释放资源。'
        setLoading(false)
        setLoadError(msg)
        onStatusChange(plugin.id, { loading: false, loadError: msg })
      }

      el.addEventListener('did-start-loading', handleStart)
      el.addEventListener('did-stop-loading', handleStop)
      el.addEventListener('did-fail-load', handleFail)
      el.addEventListener('crashed', handleCrashed)
      el.addEventListener('render-process-gone', handleCrashed)

      return () => {
        el.removeEventListener('did-start-loading', handleStart)
        el.removeEventListener('did-stop-loading', handleStop)
        el.removeEventListener('did-fail-load', handleFail)
        el.removeEventListener('crashed', handleCrashed)
        el.removeEventListener('render-process-gone', handleCrashed)
      }
    }, [plugin.id, onStatusChange])

    const handleRetry = () => {
      setLoadError(null)
      try {
        webviewRef.current?.reload()
      } catch {
        // ignore if webview not yet ready
      }
    }

    return (
      <div
        className={`plugin-webview-slot ${isVisible ? 'visible' : 'hidden'}`}
        data-plugin-id={plugin.id}
        aria-hidden={!isVisible}
      >
        {loading && isVisible && <div className="plugin-loading-bar" />}
        <webview
          ref={setElRef}
          src={state.resolvedEntryUrl}
          partition={state.partition}
          webpreferences="contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes"
          className="plugin-webview"
        />
        {loadError && isVisible && (
          <div className="plugin-webview-error-overlay">
            <AlertTriangle size={20} />
            <div className="plugin-webview-error-title">{plugin.name} 暂时无法加载</div>
            <div className="plugin-webview-error-desc">{loadError}</div>
            <div className="plugin-webview-error-url">{state.resolvedEntryUrl}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
              <button className="primary" onClick={handleRetry}>
                重新加载
              </button>
              <button onClick={() => onHibernate(plugin.id)}>休眠释放</button>
            </div>
          </div>
        )}
      </div>
    )
  }
)

PluginWebviewSlot.displayName = 'PluginWebviewSlot'

interface PluginManageModalProps {
  open: boolean
  editingPluginId: string | null
  plugins: GlobalPlugin[]
  runtimeStates: Record<string, GlobalPluginState>
  autoHibernateMinutes: number | null
  dockWidth: number
  onClose: () => void
}

const PluginManageModal: React.FC<PluginManageModalProps> = ({
  open,
  editingPluginId,
  plugins,
  runtimeStates,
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
  const [formError, setFormError] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [idleInput, setIdleInput] = useState(autoHibernateMinutes ? String(autoHibernateMinutes) : '')
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null)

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

  const startEdit = useCallback((plugin: GlobalPlugin) => {
    setFormMode('edit')
    setFormTargetId(plugin.id)
    setName(plugin.name)
    setIcon(plugin.icon || 'plug')
    setEntryUrlOrPath(plugin.entryUrlOrPath)
    setEnabled(plugin.enabled)
    setPinned(plugin.pinned)
    setFormError(null)
  }, [])

  const pluginsRef = useRef(plugins)
  pluginsRef.current = plugins

  useEffect(() => {
    if (!open) return
    setConfirmDeleteId(null)
    setSettingsMsg(null)
    if (editingPluginId) {
      const target = pluginsRef.current.find((p) => p.id === editingPluginId)
      if (target) {
        startEdit(target)
        return
      }
    }
    startCreate()
  }, [open, editingPluginId, startCreate, startEdit])

  useEffect(() => {
    if (!open) return
    setIdleInput(autoHibernateMinutes ? String(autoHibernateMinutes) : '')
  }, [open, autoHibernateMinutes])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, onClose])

  if (!open) return null

  const sortedPlugins = [...plugins].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
  )
  const activeCount = Object.values(runtimeStates).filter((s) => s.status === 'active').length

  const handleBrowseHtml = async () => {
    const picked = await pickHtmlFile()
    if (picked) {
      setEntryUrlOrPath(picked)
      if (!name.trim()) {
        const base = picked.split(/[\\/]/).pop()?.replace(/\.html?$/i, '') ?? ''
        if (base) setName(base)
      }
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    if (!name.trim()) {
      setFormError('请输入插件名称。')
      return
    }
    if (!entryUrlOrPath.trim()) {
      setFormError('请输入插件 URL（https:// 或 http://localhost）或选择本机 .html 文件。')
      return
    }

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
        startCreate()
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
        startCreate()
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleMove = async (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= sortedPlugins.length) return
    const ids = sortedPlugins.map((p) => p.id)
    const [moved] = ids.splice(index, 1)
    ids.splice(targetIndex, 0, moved)
    await reorderPlugins(ids)
  }

  const handleSaveIdleSetting = async () => {
    const trimmed = idleInput.trim()
    if (!trimmed) {
      await setAutoHibernateMinutes(null)
      setSettingsMsg('已关闭后台闲置自动休眠')
      setTimeout(() => setSettingsMsg(null), 2500)
      return
    }
    const num = Number.parseInt(trimmed, 10)
    if (!Number.isFinite(num) || num < 1) {
      setFormError('闲置自动休眠分钟数须为正整数（或留空禁用）。')
      return
    }
    await setAutoHibernateMinutes(num)
    setSettingsMsg(`已保存：后台非聚焦插件闲置 ${num} 分钟后自动休眠`)
    setTimeout(() => setSettingsMsg(null), 2500)
  }

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div className="modal-card plugin-manage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Plug size={15} />
            <strong>全局插件栏管理（跨项目永久常驻）</strong>
            <span className="badge">共 {sortedPlugins.length} 个 · 活跃 {activeCount}</span>
          </div>
          <button disabled={submitting} onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          {/* Existing Plugins List */}
          <div>
            <div className="section-title">
              <span>已注册全局插件（可重排、固定、启停与休眠释放进程）</span>
              {formMode === 'edit' && (
                <button style={{ fontSize: 11 }} onClick={startCreate}>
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
                          className="ghost"
                          title="上移"
                          disabled={idx === 0}
                          onClick={() => void handleMove(idx, -1)}
                        >
                          <ChevronUp size={13} />
                        </button>
                        <button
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
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{plugin.name}</strong>
                          <span className={`badge plugin-status-${st?.status ?? 'hibernated'}`}>
                            {formatStatusLabel(st?.status)}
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
                              title="休眠并卸载 <webview> 释放进程"
                              onClick={() => void hibernatePlugin(plugin.id)}
                            >
                              休眠
                            </button>
                          ) : (
                            <button
                              title="唤醒并打开插件"
                              onClick={() => {
                                void activatePlugin(plugin.id)
                                onClose()
                              }}
                            >
                              唤醒
                            </button>
                          ))}
                        <button
                          title={plugin.pinned ? '取消固定到右侧栏' : '固定到右侧栏'}
                          onClick={() => void updatePlugin(plugin.id, { pinned: !plugin.pinned })}
                        >
                          {plugin.pinned ? <Pin size={13} /> : <PinOff size={13} />}
                        </button>
                        <button
                          title={plugin.enabled ? '禁用插件' : '启用插件'}
                          onClick={() => void updatePlugin(plugin.id, { enabled: !plugin.enabled })}
                        >
                          {plugin.enabled ? '禁用' : '启用'}
                        </button>
                        <button title="编辑插件" onClick={() => startEdit(plugin)}>
                          <Pencil size={13} />
                        </button>
                        {confirmDeleteId === plugin.id ? (
                          <button
                            className="danger"
                            onClick={() => {
                              setConfirmDeleteId(null)
                              void deletePlugin(plugin.id)
                            }}
                          >
                            确认删除
                          </button>
                        ) : (
                          <button
                            className="danger"
                            title="删除插件"
                            onClick={() => setConfirmDeleteId(plugin.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Add / Edit Plugin Form */}
          <form className="plugin-form-box" onSubmit={(e) => void handleSubmit(e)}>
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

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 160px', gap: 8 }}>
              <label className="switch-field">
                <span>插件名称</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：API 调试台 / 文档速查 / 内部工单"
                  disabled={submitting}
                />
              </label>
              <label className="switch-field">
                <span>图标（预设名或 Emoji）</span>
                <input
                  value={icon}
                  onChange={(e) => setIcon(e.target.value)}
                  placeholder="plug / globe / 🔌"
                  disabled={submitting}
                />
              </label>
            </div>

            <div className="plugin-icon-presets">
              {ICON_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className={`plugin-icon-preset-btn ${icon === preset.key ? 'active' : ''}`}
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
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <FolderOpen size={13} />
                    浏览 HTML...
                  </span>
                </button>
              </div>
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
              <button type="submit" className="primary" disabled={submitting}>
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
                  style={{ width: 84 }}
                  value={idleInput}
                  onChange={(e) => setIdleInput(e.target.value)}
                  placeholder="留空禁用"
                />
              </label>
              <button type="button" onClick={() => void handleSaveIdleSetting()}>
                保存休眠策略
              </button>
              <button
                type="button"
                disabled={activeCount === 0}
                onClick={() => void hibernateAllPlugins(false)}
              >
                一键休眠全部（{activeCount}）
              </button>
              <button
                type="button"
                disabled={dockWidth === PLUGIN_DOCK_DEFAULT_WIDTH}
                onClick={() => void setWidth(PLUGIN_DOCK_DEFAULT_WIDTH, true)}
              >
                重置宽度（当前 {dockWidth}px）
              </button>
            </div>
            {settingsMsg && <div style={{ fontSize: 12, color: '#86efac', marginTop: 6 }}>{settingsMsg}</div>}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Far-right persistent GlobalPluginDock (4th zone of App.tsx).
 *
 * CRITICAL INVARIANTS:
 * - Mounted at App top-level and NEVER subscribed to selectedProjectId or activeSessionId.
 * - Switching projects/sessions NEVER unmounts, reloads, or reorders plugins.
 * - Active plugins stay mounted in stable `plugin.id` order (even when icons are reordered).
 * - Hibernating or disabling a plugin immediately unmounts its <webview> DOM node to free Guest memory.
 */
export const GlobalPluginDock: React.FC = React.memo(() => {
  const caps = useRemoteCapabilities()
  const isRemoteRestricted = !caps.canUseLocalPluginWebview
  const plugins = usePluginDockStore((s) => s.plugins)
  const runtimeStates = usePluginDockStore((s) => s.runtimeStates)
  const dockSettings = usePluginDockStore((s) => s.dockSettings)
  const loaded = usePluginDockStore((s) => s.loaded)
  const manageModalOpen = usePluginDockStore((s) => s.manageModalOpen)
  const editingPluginId = usePluginDockStore((s) => s.editingPluginId)
  const error = usePluginDockStore((s) => s.error)

  const bootstrap = usePluginDockStore((s) => s.bootstrap)
  const selectPlugin = usePluginDockStore((s) => s.selectPlugin)
  const activatePlugin = usePluginDockStore((s) => s.activatePlugin)
  const hibernatePlugin = usePluginDockStore((s) => s.hibernatePlugin)
  const hibernateAllPlugins = usePluginDockStore((s) => s.hibernateAllPlugins)
  const setCollapsed = usePluginDockStore((s) => s.setCollapsed)
  const setWidth = usePluginDockStore((s) => s.setWidth)
  const reorderPlugins = usePluginDockStore((s) => s.reorderPlugins)
  const openManageModal = usePluginDockStore((s) => s.openManageModal)
  const closeManageModal = usePluginDockStore((s) => s.closeManageModal)
  const clearError = usePluginDockStore((s) => s.clearError)
  const runIdleHibernationCheck = usePluginDockStore((s) => s.runIdleHibernationCheck)

  const webviewRefs = useRef<Map<string, ElectronWebviewElement>>(new Map())
  const [, setWebviewStatusById] = useState<Record<string, WebviewStatusInfo>>({})
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{
    targetId: string
    position: 'before' | 'after'
  } | null>(null)
  const [resizing, setResizing] = useState(false)
  const remoteExpanded = useLayoutStore((s) => s.remotePluginDockExpanded)
  const setRemoteExpanded = useLayoutStore((s) => s.setRemotePluginDockExpanded)
  const setGlobalResizing = useLayoutStore((s) => s.setResizing)
  const panelRef = useRef<HTMLElement | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const liveWidthRef = useRef(dockSettings.width)
  liveWidthRef.current = dockSettings.width

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.()
      resizeCleanupRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!loaded) {
      void bootstrap()
    }
  }, [loaded, bootstrap])

  // Periodic background idle auto-hibernation sweep (local Electron host only)
  useEffect(() => {
    if (isRemoteRestricted) return
    const minutes = dockSettings.autoHibernateMinutes
    if (!minutes || minutes < 1) return
    const timer = window.setInterval(() => {
      void runIdleHibernationCheck()
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [isRemoteRestricted, dockSettings.autoHibernateMinutes, runIdleHibernationCheck])

  const registerWebviewRef = useCallback((pluginId: string, el: ElectronWebviewElement | null) => {
    if (el) {
      webviewRefs.current.set(pluginId, el)
    } else {
      webviewRefs.current.delete(pluginId)
    }
  }, [])

  const handleWebviewStatus = useCallback((pluginId: string, info: WebviewStatusInfo) => {
    setWebviewStatusById((prev) => {
      const cur = prev[pluginId]
      if (cur && cur.loading === info.loading && cur.loadError === info.loadError) return prev
      return { ...prev, [pluginId]: info }
    })
  }, [])

  const railPlugins = useMemo(
    () => getVisibleRailPlugins(plugins, runtimeStates, dockSettings.activePluginId),
    [plugins, runtimeStates, dockSettings.activePluginId]
  )

  const mountedEntries = useMemo(
    () => getMountedWebviewEntries(plugins, runtimeStates),
    [plugins, runtimeStates]
  )

  const activePlugin = useMemo(
    () => plugins.find((p) => p.id === dockSettings.activePluginId) ?? null,
    [plugins, dockSettings.activePluginId]
  )

  const activeState = activePlugin ? runtimeStates[activePlugin.id] ?? null : null
  const activeCount = isRemoteRestricted ? 0 : mountedEntries.length
  const isExpanded = isRemoteRestricted ? remoteExpanded : !dockSettings.collapsed

  const handleStartResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      resizeCleanupRef.current?.()
      const startX = e.clientX
      const renderedWidth = panelRef.current?.offsetWidth
      const startWidth =
        renderedWidth && renderedWidth > 0 ? renderedWidth : liveWidthRef.current
      liveWidthRef.current = startWidth
      setResizing(true)
      setGlobalResizing(true)

      let finished = false
      const onMouseMove = (moveEvt: MouseEvent) => {
        const delta = startX - moveEvt.clientX
        const nextWidth = clampPluginDockWidth(startWidth + delta)
        liveWidthRef.current = nextWidth
        void setWidth(nextWidth, false)
      }

      const finishResize = (persist: boolean) => {
        if (finished) return
        finished = true
        window.removeEventListener('mousemove', onMouseMove)
        window.removeEventListener('mouseup', onMouseUp)
        window.removeEventListener('blur', onBlur)
        resizeCleanupRef.current = null
        setResizing(false)
        setGlobalResizing(false)
        if (persist) {
          void setWidth(liveWidthRef.current, true)
        }
      }

      const onMouseUp = () => finishResize(true)
      const onBlur = () => finishResize(true)

      resizeCleanupRef.current = () => finishResize(false)
      window.addEventListener('mousemove', onMouseMove)
      window.addEventListener('mouseup', onMouseUp)
      window.addEventListener('blur', onBlur)
    },
    [setWidth, setGlobalResizing]
  )

  const handleRailDrop = async (targetId: string, position: 'before' | 'after') => {
    const dragged = draggingId
    setDraggingId(null)
    setDropIndicator(null)
    if (!dragged || dragged === targetId) return

    const fullOrderedIds = [...plugins]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((p) => p.id)
    const nextOrder = reorderPluginIds(fullOrderedIds, dragged, targetId, position)
    await reorderPlugins(nextOrder)
  }

  const handleWebviewAction = (action: 'back' | 'forward' | 'reload') => {
    if (!activePlugin) return
    const el = webviewRefs.current.get(activePlugin.id)
    if (!el) return
    try {
      if (action === 'back' && el.canGoBack()) el.goBack()
      if (action === 'forward' && el.canGoForward()) el.goForward()
      if (action === 'reload') el.reload()
    } catch {
      // ignore if guest is not attached yet
    }
  }

  const handleToggleCollapse = () => {
    if (isRemoteRestricted) {
      setRemoteExpanded(!remoteExpanded)
      return
    }
    if (isExpanded) {
      void setCollapsed(true)
      return
    }
    if (dockSettings.activePluginId) {
      void setCollapsed(false)
    } else if (railPlugins.length > 0) {
      void selectPlugin(railPlugins[0].id)
    } else {
      void setCollapsed(false)
    }
  }

  return (
    <>
      <aside className="plugin-dock" aria-label="全局插件栏">
        {/* Left drag-to-resize handle (visible only when expanded) */}
        {isExpanded && !isRemoteRestricted && (
          <div
            className={`plugin-dock-resizer ${resizing ? 'resizing' : ''}`}
            onMouseDown={handleStartResize}
            title="左右拖拽调整全局插件栏宽度（240–720px，自动记忆）"
          />
        )}

        {/* Expandable Panel — kept mounted when collapsed with width: 0 so active <webview> never reloads */}
        <section
          ref={panelRef}
          className={`plugin-dock-panel ${isExpanded ? 'expanded' : 'collapsed'}`}
          style={{ width: isExpanded ? `var(--plugin-dock-w, ${dockSettings.width}px)` : 0 }}
          aria-hidden={!isExpanded}
        >
          <div
            className="plugin-dock-panel-inner"
            style={{
              width: isExpanded ? `var(--plugin-dock-w, ${dockSettings.width}px)` : dockSettings.width
            }}
          >
            <div className="panel-header plugin-panel-header">
              <div className="plugin-panel-title">
                {activePlugin ? (
                  <>
                    <span className="plugin-header-icon">{renderPluginIcon(activePlugin.icon, 15)}</span>
                    <strong className="ellipsis" title={activePlugin.name}>
                      {activePlugin.name}
                    </strong>
                    <span
                      className={`badge plugin-status-${activeState?.status ?? 'hibernated'}`}
                      title={activeState?.partition ?? ''}
                    >
                      {formatStatusLabel(activeState?.status)}
                    </span>
                  </>
                ) : (
                  <>
                    <Plug size={15} />
                    <strong>全局插件栏</strong>
                  </>
                )}
              </div>

              <div className="plugin-panel-actions">
                {!isRemoteRestricted && activePlugin && activeState?.status === 'active' && (
                  <>
                    <button
                      className="ghost"
                      title="后退"
                      onClick={() => handleWebviewAction('back')}
                    >
                      <ArrowLeft size={13} />
                    </button>
                    <button
                      className="ghost"
                      title="前进"
                      onClick={() => handleWebviewAction('forward')}
                    >
                      <ArrowRight size={13} />
                    </button>
                    <button
                      className="ghost"
                      title="刷新插件"
                      onClick={() => handleWebviewAction('reload')}
                    >
                      <RotateCw size={13} />
                    </button>
                    <button
                      className="ghost"
                      title="休眠当前插件（卸载 <webview> 释放进程内存）"
                      onClick={() => void hibernatePlugin(activePlugin.id)}
                    >
                      <Moon size={13} />
                    </button>
                  </>
                )}
                {!isRemoteRestricted &&
                  activePlugin &&
                  activePlugin.enabled &&
                  activeState?.status === 'hibernated' && (
                    <button
                      className="primary"
                      style={{ fontSize: 11, padding: '2px 7px' }}
                      onClick={() => void activatePlugin(activePlugin.id)}
                    >
                      唤醒
                    </button>
                  )}
                {!isRemoteRestricted && activePlugin && (
                  <button
                    className="ghost"
                    title="配置此插件"
                    onClick={() => openManageModal(activePlugin.id)}
                  >
                    <Settings2 size={13} />
                  </button>
                )}
                <button
                  className="ghost"
                  title="折叠面板（保留活跃插件状态）"
                  onClick={() =>
                    isRemoteRestricted ? setRemoteExpanded(false) : void setCollapsed(true)
                  }
                >
                  <PanelRightClose size={14} />
                </button>
              </div>
            </div>

            {error && (
              <div className="plugin-dock-error">
                <span className="ellipsis" title={error}>
                  {error}
                </span>
                <button className="ghost" onClick={clearError}>
                  <X size={12} />
                </button>
              </div>
            )}

            <div className="plugin-panel-body">
              {isRemoteRestricted ? (
                <div className="plugin-placeholder">
                  <Shield size={26} style={{ color: 'var(--amber)' }} />
                  <div className="plugin-placeholder-title">远程模式 · 主机插件面板不可用</div>
                  <div className="plugin-placeholder-desc">
                    {caps.localPluginWebviewReason ??
                      '远程连接模式下主机的本地插件 <webview> 不可跨机代理；切回本机工作台后即可使用全部插件。'}
                  </div>
                  {plugins.length > 0 && (
                    <div
                      style={{
                        width: '100%',
                        maxHeight: 220,
                        overflowY: 'auto',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        marginTop: 4,
                        textAlign: 'left'
                      }}
                    >
                      {plugins.map((p) => (
                        <div
                          key={p.id}
                          style={{
                            padding: '6px 8px',
                            borderRadius: 6,
                            border: '1px solid var(--border)',
                            background: 'var(--bg-0)',
                            fontSize: 11.5
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {renderPluginIcon(p.icon, 13)}
                            <strong className="ellipsis">{p.name}</strong>
                            <span className="badge">{p.enabled ? '主机已启用' : '已禁用'}</span>
                          </div>
                          <div
                            className="ellipsis"
                            style={{ fontFamily: 'var(--mono)', fontSize: 10.5, color: 'var(--text-2)', marginTop: 2 }}
                            title={p.entryUrlOrPath}
                          >
                            {p.entryUrlOrPath}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {/* Persistent Webview Host Layer: sorted by immutable plugin.id */}
                  <div className="plugin-webview-layer">
                    {mountedEntries.map(({ plugin, state }) => (
                      <PluginWebviewSlot
                        key={`${plugin.id}:${state.resolvedEntryUrl}`}
                        plugin={plugin}
                        state={state}
                        isVisible={isExpanded && dockSettings.activePluginId === plugin.id}
                        onRegisterRef={registerWebviewRef}
                        onStatusChange={handleWebviewStatus}
                        onHibernate={(id) => void hibernatePlugin(id)}
                      />
                    ))}
                  </div>

                  {/* Transparent shield during drag resize so guest <webview> doesn't steal mousemove */}
                  {resizing && <div className="plugin-resize-shield" />}

                  {/* Empty / Hibernated / Disabled States */}
                  {!activePlugin && (
                    <div className="plugin-placeholder">
                      <Plug size={28} style={{ opacity: 0.55 }} />
                      <div className="plugin-placeholder-title">
                        {plugins.length === 0 ? '尚未配置全局插件' : '选择一个全局插件'}
                      </div>
                      <div className="plugin-placeholder-desc">
                        固定在最右侧的工具面板跨项目、跨会话永久常驻，支持 <code>https://</code>、
                        <code>http://localhost</code> 与本机 <code>.html</code>，运行在硬沙箱隔离进程中。
                      </div>
                      <button className="primary" onClick={() => openManageModal(null)}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Plus size={14} />
                          {plugins.length === 0 ? '添加第一个插件' : '管理全局插件'}
                        </span>
                      </button>
                    </div>
                  )}

                  {activePlugin && activeState?.status === 'hibernated' && (
                    <div className="plugin-placeholder">
                      <div className="plugin-placeholder-icon-lg">
                        {renderPluginIcon(activePlugin.icon, 26)}
                      </div>
                      <div className="plugin-placeholder-title">{activePlugin.name} 已休眠</div>
                      <div className="plugin-placeholder-desc">
                        休眠态不挂载 <code>&lt;webview&gt;</code>、零 Guest 进程内存占用。点击唤醒后将在独立沙箱
                        <code> {activeState.partition} </code>中加载。
                      </div>
                      <div className="plugin-placeholder-url">{activePlugin.entryUrlOrPath}</div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          className="primary"
                          onClick={() => void activatePlugin(activePlugin.id)}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Play size={13} />
                            立即唤醒插件
                          </span>
                        </button>
                        <button onClick={() => openManageModal(activePlugin.id)}>编辑配置</button>
                      </div>
                    </div>
                  )}

                  {activePlugin && !activePlugin.enabled && (
                    <div className="plugin-placeholder">
                      <AlertTriangle size={24} style={{ color: 'var(--amber)' }} />
                      <div className="plugin-placeholder-title">{activePlugin.name} 已禁用</div>
                      <div className="plugin-placeholder-desc">
                        可在插件管理弹窗中重新启用此插件。
                      </div>
                      <button onClick={() => openManageModal(activePlugin.id)}>打开插件管理</button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>

        {/* Far-Right Fixed Icon Rail (Always Visible) */}
        <nav className="plugin-dock-rail" aria-label="全局插件快捷栏">
          <div className="plugin-rail-top">
            <button
              className="plugin-rail-btn"
              title={isExpanded ? '折叠全局插件面板' : '展开全局插件面板'}
              onClick={handleToggleCollapse}
            >
              {isExpanded ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
            </button>
          </div>

          <div className="plugin-rail-list">
            {railPlugins.map((plugin) => {
              const st = runtimeStates[plugin.id]
              const isSelected = isExpanded && dockSettings.activePluginId === plugin.id
              const isActive = st?.status === 'active'
              const isDropBefore =
                dropIndicator?.targetId === plugin.id && dropIndicator.position === 'before'
              const isDropAfter =
                dropIndicator?.targetId === plugin.id && dropIndicator.position === 'after'

              return (
                <div
                  key={plugin.id}
                  className={`plugin-rail-item-wrap ${isDropBefore ? 'drop-before' : ''} ${
                    isDropAfter ? 'drop-after' : ''
                  } ${draggingId === plugin.id ? 'dragging' : ''}`}
                  draggable={!isRemoteRestricted}
                  onDragStart={(e) => {
                    if (isRemoteRestricted) return
                    setDraggingId(plugin.id)
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', plugin.id)
                  }}
                  onDragOver={(e) => {
                    if (!draggingId || draggingId === plugin.id) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    const rect = e.currentTarget.getBoundingClientRect()
                    const position =
                      e.clientY - rect.top < rect.height / 2 ? 'before' : 'after'
                    setDropIndicator({ targetId: plugin.id, position })
                  }}
                  onDragLeave={() => {
                    setDropIndicator((cur) => (cur?.targetId === plugin.id ? null : cur))
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    const rect = e.currentTarget.getBoundingClientRect()
                    const position =
                      e.clientY - rect.top < rect.height / 2 ? 'before' : 'after'
                    void handleRailDrop(plugin.id, position)
                  }}
                  onDragEnd={() => {
                    setDraggingId(null)
                    setDropIndicator(null)
                  }}
                >
                  <button
                    className={`plugin-rail-btn ${isSelected ? 'selected' : ''} ${
                      isActive ? 'running' : ''
                    }`}
                    title={
                      isRemoteRestricted
                        ? `${plugin.name}（远程模式下本地插件 <webview> 不可用，点击查看说明）`
                        : `${plugin.name}（${formatStatusLabel(st?.status)} · 拖拽可排序）`
                    }
                    onClick={() =>
                      isRemoteRestricted ? setRemoteExpanded(true) : void selectPlugin(plugin.id)
                    }
                  >
                    {renderPluginIcon(plugin.icon, 17)}
                    <span className={`plugin-rail-dot ${isActive ? 'active' : 'hibernated'}`} />
                    <span className="plugin-rail-grip" aria-hidden="true">
                      <GripVertical size={9} />
                    </span>
                  </button>
                </div>
              )
            })}
          </div>

          <div className="plugin-rail-bottom">
            <button
              className="plugin-rail-btn"
              disabled={isRemoteRestricted || activeCount === 0}
              title={
                isRemoteRestricted
                  ? caps.localPluginWebviewReason ?? '远程模式下不可操控主机插件进程'
                  : activeCount > 0
                    ? `一键折叠并休眠全部 ${activeCount} 个活跃插件（释放 Guest 进程）`
                    : '当前无活跃插件进程'
              }
              onClick={() => void hibernateAllPlugins(true)}
            >
              <Moon size={15} />
              {activeCount > 0 && <span className="plugin-rail-count">{activeCount}</span>}
            </button>
            <button
              className="plugin-rail-btn"
              disabled={isRemoteRestricted}
              title={
                isRemoteRestricted
                  ? caps.localPluginWebviewReason ?? '远程模式下仅可只读查看插件列表'
                  : '管理全局插件（新增 / 编辑 / 排序 / 休眠策略）'
              }
              onClick={() => openManageModal(null)}
            >
              <Plus size={16} />
            </button>
          </div>
        </nav>
      </aside>

      {!isRemoteRestricted && (
        <PluginManageModal
          open={manageModalOpen}
          editingPluginId={editingPluginId}
          plugins={plugins}
          runtimeStates={runtimeStates}
          autoHibernateMinutes={dockSettings.autoHibernateMinutes}
          dockWidth={dockSettings.width}
          onClose={closeManageModal}
        />
      )}
    </>
  )
})

GlobalPluginDock.displayName = 'GlobalPluginDock'
