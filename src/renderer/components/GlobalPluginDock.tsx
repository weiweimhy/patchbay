import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  BookOpen,
  CheckCircle2,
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
  ListFilter,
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
import { confirmAction } from '../stores/dialogStore'
import { useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import type { ElectronWebviewElement, WebviewDidFailLoadEvent } from '../types/webview'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { computeMaxDraggablePaneWidth, computeResizerKeyAction } from '../utils/layoutClamp'
import {
  clampPluginDockWidth,
  derivePluginRailIndicator,
  getMountedWebviewEntries,
  getUnpinnedEnabledPlugins,
  getVisibleRailPlugins,
  isNarrowPluginDrawer,
  isPluginManageFormDirty,
  isUltraNarrowPluginDrawer,
  matchIconPresetKey,
  PLUGIN_DOCK_DEFAULT_WIDTH,
  PLUGIN_DOCK_MAX_WIDTH,
  PLUGIN_DOCK_MIN_WIDTH,
  pruneWebviewStatusMap,
  reorderPluginIds,
  shouldCloseUnpinnedMenu,
  shouldShowPluginDockRail,
  validatePluginEntryInput,
  type PluginRailIndicator
} from '../utils/pluginDockHelpers'
import { ModalShell } from './ModalShell'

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

const ICON_PRESET_KEYS = ICON_PRESETS.map((p) => p.key)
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

function formatIndicatorLabel(indicator: PluginRailIndicator): string {
  switch (indicator) {
    case 'loading':
      return '加载中'
    case 'error':
      return '加载异常'
    case 'active':
      return '运行中'
    case 'disabled':
      return '已禁用'
    default:
      return '已休眠'
  }
}

interface WebviewStatusInfo {
  loading: boolean
  loadError: string | null
  crashed: boolean
  canGoBack: boolean
  canGoForward: boolean
}

interface PluginWebviewSlotProps {
  plugin: GlobalPlugin
  state: GlobalPluginState
  isVisible: boolean
  remountSignal: number
  onRegisterRef: (pluginId: string, el: ElectronWebviewElement | null) => void
  onStatusChange: (pluginId: string, info: WebviewStatusInfo) => void
  onHibernate: (pluginId: string) => void
}

const PluginWebviewSlot: React.FC<PluginWebviewSlotProps> = React.memo(
  ({ plugin, state, isVisible, remountSignal, onRegisterRef, onStatusChange, onHibernate }) => {
    const webviewRef = useRef<ElectronWebviewElement | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [loading, setLoading] = useState(true)
    const [crashed, setCrashed] = useState(false)
    const [remountNonce, setRemountNonce] = useState(0)

    const effectiveRemountKey = remountNonce + remountSignal

    const statusSnapshotRef = useRef<WebviewStatusInfo>({
      loading: true,
      loadError: null,
      crashed: false,
      canGoBack: false,
      canGoForward: false
    })

    const emitStatus = useCallback(
      (patch: Partial<WebviewStatusInfo>) => {
        const next: WebviewStatusInfo = { ...statusSnapshotRef.current, ...patch }
        statusSnapshotRef.current = next
        onStatusChange(plugin.id, next)
      },
      [plugin.id, onStatusChange]
    )

    const readNavFlags = (el: ElectronWebviewElement | null): { canGoBack: boolean; canGoForward: boolean } => {
      if (!el) return { canGoBack: false, canGoForward: false }
      try {
        return {
          canGoBack: Boolean(el.canGoBack()),
          canGoForward: Boolean(el.canGoForward())
        }
      } catch {
        return { canGoBack: false, canGoForward: false }
      }
    }

    const setElRef = useCallback(
      (node: ElectronWebviewElement | null) => {
        webviewRef.current = node
        onRegisterRef(plugin.id, node)
      },
      [plugin.id, onRegisterRef]
    )

    // Reset local state when parent triggers a remount signal
    useEffect(() => {
      if (remountSignal > 0) {
        setCrashed(false)
        setLoadError(null)
        setLoading(true)
        emitStatus({
          loading: true,
          loadError: null,
          crashed: false,
          canGoBack: false,
          canGoForward: false
        })
      }
    }, [remountSignal, emitStatus])

    useEffect(() => {
      const el = webviewRef.current
      if (!el) return

      const syncNav = () => {
        const nav = readNavFlags(el)
        emitStatus(nav)
      }

      const handleStart = () => {
        setLoading(true)
        setLoadError(null)
        setCrashed(false)
        emitStatus({ loading: true, loadError: null, crashed: false })
      }
      const handleStop = () => {
        const nav = readNavFlags(el)
        setLoading(false)
        emitStatus({ loading: false, ...nav })
      }
      const handleNavigate = () => {
        syncNav()
      }
      const handleFail = (evt: Event) => {
        const failEvt = evt as WebviewDidFailLoadEvent
        // ERR_ABORTED (-3) happens normally on redirects/navigations; ignore it
        if (failEvt.errorCode === -3 || failEvt.isMainFrame === false) return
        const msg = `加载失败 (${failEvt.errorCode ?? 'ERR'}): ${failEvt.errorDescription || '无法访问目标页面'}`
        const nav = readNavFlags(el)
        setLoading(false)
        setCrashed(false)
        setLoadError(msg)
        emitStatus({ loading: false, loadError: msg, crashed: false, ...nav })
      }
      const handleCrashed = () => {
        const msg = '插件独立进程已异常退出，点击「重建沙箱」将卸载并重新创建隔离实例。'
        setLoading(false)
        setCrashed(true)
        setLoadError(msg)
        emitStatus({
          loading: false,
          loadError: msg,
          crashed: true,
          canGoBack: false,
          canGoForward: false
        })
      }

      el.addEventListener('did-start-loading', handleStart)
      el.addEventListener('did-stop-loading', handleStop)
      el.addEventListener('did-navigate', handleNavigate)
      el.addEventListener('did-navigate-in-page', handleNavigate)
      el.addEventListener('did-fail-load', handleFail)
      el.addEventListener('crashed', handleCrashed)
      el.addEventListener('render-process-gone', handleCrashed)

      return () => {
        el.removeEventListener('did-start-loading', handleStart)
        el.removeEventListener('did-stop-loading', handleStop)
        el.removeEventListener('did-navigate', handleNavigate)
        el.removeEventListener('did-navigate-in-page', handleNavigate)
        el.removeEventListener('did-fail-load', handleFail)
        el.removeEventListener('crashed', handleCrashed)
        el.removeEventListener('render-process-gone', handleCrashed)
      }
    }, [plugin.id, effectiveRemountKey, emitStatus])

    const handleRetry = () => {
      if (crashed) {
        setCrashed(false)
        setLoadError(null)
        setLoading(true)
        emitStatus({
          loading: true,
          loadError: null,
          crashed: false,
          canGoBack: false,
          canGoForward: false
        })
        setRemountNonce((n) => n + 1)
        return
      }
      setLoadError(null)
      setLoading(true)
      emitStatus({ loading: true, loadError: null, crashed: false })
      try {
        webviewRef.current?.reload()
      } catch {
        setRemountNonce((n) => n + 1)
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
          key={effectiveRemountKey}
          ref={setElRef}
          src={state.resolvedEntryUrl}
          partition={state.partition}
          webpreferences="contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes"
          className="plugin-webview"
        />
        {loadError && isVisible && (
          <div className="plugin-webview-error-overlay">
            <AlertTriangle size={20} style={{ color: 'var(--red)' }} />
            <div className="plugin-webview-error-title">
              {crashed ? `${plugin.name} 沙箱进程已崩溃` : `${plugin.name} 暂时无法加载`}
            </div>
            <div className="plugin-webview-error-desc">{loadError}</div>
            <div className="plugin-webview-error-url">{state.resolvedEntryUrl}</div>
            <div className="plugin-webview-error-actions">
              <button type="button" className="primary" onClick={handleRetry}>
                {crashed ? '重建沙箱并重载' : '重新加载'}
              </button>
              <button type="button" onClick={() => onHibernate(plugin.id)}>
                休眠释放
              </button>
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
  webviewStatusById: Readonly<Record<string, WebviewStatusInfo>>
  autoHibernateMinutes: number | null
  dockWidth: number
  onClose: () => void
}

const PluginManageModal: React.FC<PluginManageModalProps> = ({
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

/**
 * Far-right persistent GlobalPluginDock (4th zone of App.tsx).
 *
 * CRITICAL INVARIANTS:
 * - Mounted at App top-level and NEVER subscribed to selectedProjectId or activeSessionId.
 * - Switching projects/sessions NEVER unmounts, reloads, or reorders plugins.
 * - Active plugins stay mounted in stable `plugin.id` order (even when icons are reordered).
 * - Hibernating or disabling a plugin immediately unmounts its <webview> DOM node to free Guest memory.
 */
export interface GlobalPluginDockProps {
  /** When true, renders embedded inside RightWorkbench without far-right rail or external resizer. */
  embedded?: boolean
  /** Visibility hint in embedded mode so <webview> slots stay mounted without visible overlap. */
  visible?: boolean
}

export const GlobalPluginDock: React.FC<GlobalPluginDockProps> = React.memo(({
  embedded = false,
  visible = true
}) => {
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
  const updatePlugin = usePluginDockStore((s) => s.updatePlugin)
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
  const mountedUrlByIdRef = useRef<Record<string, string>>({})
  const [webviewStatusById, setWebviewStatusById] = useState<Record<string, WebviewStatusInfo>>({})
  const [remountSignalById, setRemountSignalById] = useState<Record<string, number>>({})
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{
    targetId: string
    position: 'before' | 'after'
  } | null>(null)
  const [resizing, setResizing] = useState(false)
  const [renderedDrawerWidth, setRenderedDrawerWidth] = useState(dockSettings.width)
  const [unpinnedMenuOpen, setUnpinnedMenuOpen] = useState(false)
  const unpinnedPopoverRef = useRef<HTMLDivElement | null>(null)
  const unpinnedTriggerRef = useRef<HTMLButtonElement | null>(null)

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

  // Track rendered drawer width (handles responsive clamp on narrow viewports too)
  useEffect(() => {
    const node = panelRef.current
    if (!node) return
    const updateWidth = () => {
      const w = node.offsetWidth
      if (w > 0) setRenderedDrawerWidth(w)
    }
    updateWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(updateWidth)
    ro.observe(node)
    return () => ro.disconnect()
  }, [dockSettings.width])

  const unpinnedPlugins = useMemo(() => getUnpinnedEnabledPlugins(plugins), [plugins])

  // Close unpinned quick menu on Escape or click outside
  useEffect(() => {
    if (!unpinnedMenuOpen || isRemoteRestricted || unpinnedPlugins.length === 0) return
    const popEsc = pushModalEscape(() => setUnpinnedMenuOpen(false))
    const onMouseDown = (evt: MouseEvent) => {
      const target = evt.target as Node | null
      if (!target) return
      if (unpinnedPopoverRef.current?.contains(target)) return
      if (unpinnedTriggerRef.current?.contains(target)) return
      setUnpinnedMenuOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    return () => {
      popEsc()
      window.removeEventListener('mousedown', onMouseDown)
    }
  }, [unpinnedMenuOpen, isRemoteRestricted, unpinnedPlugins.length])

  // Force-close unpinned quick menu when last unpinned item is pinned or remote mode restricts dock
  useEffect(() => {
    if (shouldCloseUnpinnedMenu(unpinnedMenuOpen, unpinnedPlugins.length, isRemoteRestricted)) {
      setUnpinnedMenuOpen(false)
    }
  }, [unpinnedMenuOpen, unpinnedPlugins.length, isRemoteRestricted])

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
      if (
        cur &&
        cur.loading === info.loading &&
        cur.loadError === info.loadError &&
        cur.crashed === info.crashed &&
        cur.canGoBack === info.canGoBack &&
        cur.canGoForward === info.canGoForward
      ) {
        return prev
      }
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

  // Prune stale webview crash/error status whenever a plugin hibernates, is removed, or changes URL
  useEffect(() => {
    const prevUrls = mountedUrlByIdRef.current
    setWebviewStatusById((prev) => pruneWebviewStatusMap(prev, mountedEntries, prevUrls))
    const nextUrls: Record<string, string> = {}
    for (const entry of mountedEntries) {
      nextUrls[entry.plugin.id] = entry.state.resolvedEntryUrl
    }
    mountedUrlByIdRef.current = nextUrls
  }, [mountedEntries])

  const activePlugin = useMemo(
    () => plugins.find((p) => p.id === dockSettings.activePluginId) ?? null,
    [plugins, dockSettings.activePluginId]
  )

  const activeState = activePlugin ? runtimeStates[activePlugin.id] ?? null : null
  const activeWebviewStatus = activePlugin ? webviewStatusById[activePlugin.id] ?? null : null
  const activeIndicator: PluginRailIndicator = activePlugin
    ? derivePluginRailIndicator(activeState?.status, activeWebviewStatus)
    : 'hibernated'
  const activeCount = isRemoteRestricted ? 0 : mountedEntries.length
  const isExpanded = embedded
    ? visible
    : isRemoteRestricted
      ? remoteExpanded
      : !dockSettings.collapsed
  const effectiveDrawerWidth = renderedDrawerWidth || dockSettings.width
  const isNarrowDrawer = isExpanded && isNarrowPluginDrawer(effectiveDrawerWidth)
  const isUltraNarrowDrawer = isExpanded && isUltraNarrowPluginDrawer(effectiveDrawerWidth)

  const getMaxPluginDragWidth = useCallback((): number => {
    const layout = useLayoutStore.getState()
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280
    return computeMaxDraggablePaneWidth({
      pane: 'plugin',
      viewportWidth,
      leftWidth: layout.leftWidth,
      rightWidth: layout.rightWidth,
      leftCollapsed: layout.leftCollapsed,
      rightCollapsed: layout.rightCollapsed,
      pluginDockExpanded: true,
      pluginDockWidth: liveWidthRef.current,
      hasPluginDockResizer: true,
      minWidth: PLUGIN_DOCK_MIN_WIDTH,
      maxWidth: PLUGIN_DOCK_MAX_WIDTH
    })
  }, [])

  const handleStartResize = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault()
      resizeCleanupRef.current?.()
      const startX = e.clientX
      const renderedWidth = panelRef.current?.offsetWidth
      const startWidth =
        renderedWidth && renderedWidth > 0 ? renderedWidth : liveWidthRef.current
      const maxBudgetWidth = getMaxPluginDragWidth()
      liveWidthRef.current = startWidth
      setResizing(true)
      setGlobalResizing(true)

      let finished = false
      const onMouseMove = (moveEvt: MouseEvent) => {
        const delta = startX - moveEvt.clientX
        const clampedMax = Math.max(PLUGIN_DOCK_MIN_WIDTH, maxBudgetWidth)
        const nextWidth = Math.min(clampedMax, clampPluginDockWidth(startWidth + delta))
        liveWidthRef.current = nextWidth
        panelRef.current?.style.setProperty('--plugin-dock-w', `${nextWidth}px`)
      }

      const finishResize = (persist: boolean) => {
        if (finished) return
        finished = true
        window.removeEventListener('mousemove', onMouseMove)
        window.removeEventListener('mouseup', onMouseUp)
        window.removeEventListener('blur', onBlur)
        resizeCleanupRef.current = null
        panelRef.current?.style.removeProperty('--plugin-dock-w')
        setResizing(false)
        setGlobalResizing(false)
        if (persist) {
          const finalBudget = Math.max(PLUGIN_DOCK_MIN_WIDTH, getMaxPluginDragWidth())
          const finalWidth = Math.min(finalBudget, clampPluginDockWidth(liveWidthRef.current))
          void setWidth(finalWidth, true)
        }
      }

      const onMouseUp = () => finishResize(true)
      const onBlur = () => finishResize(true)

      resizeCleanupRef.current = () => finishResize(false)
      window.addEventListener('mousemove', onMouseMove)
      window.addEventListener('mouseup', onMouseUp)
      window.addEventListener('blur', onBlur)
    },
    [setWidth, setGlobalResizing, getMaxPluginDragWidth]
  )

  const handlePluginResizerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const action = computeResizerKeyAction('right', e.key, e.shiftKey)
      if (!action) return
      e.preventDefault()
      if (action.type === 'reset') {
        void setWidth(PLUGIN_DOCK_DEFAULT_WIDTH, true)
        return
      }
      const maxBudgetWidth = getMaxPluginDragWidth()
      const baseWidth =
        panelRef.current && panelRef.current.offsetWidth > 0
          ? panelRef.current.offsetWidth
          : dockSettings.width
      const nextWidth = Math.min(maxBudgetWidth, clampPluginDockWidth(baseWidth + action.delta))
      void setWidth(nextWidth, true)
    },
    [dockSettings.width, setWidth, getMaxPluginDragWidth]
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
    if (action === 'reload' && activeWebviewStatus?.crashed) {
      setRemountSignalById((prev) => ({
        ...prev,
        [activePlugin.id]: (prev[activePlugin.id] ?? 0) + 1
      }))
      return
    }
    const el = webviewRefs.current.get(activePlugin.id)
    if (!el) return
    try {
      if (action === 'back' && el.canGoBack()) el.goBack()
      if (action === 'forward' && el.canGoForward()) el.goForward()
      if (action === 'reload') el.reload()
    } catch {
      if (action === 'reload') {
        setRemountSignalById((prev) => ({
          ...prev,
          [activePlugin.id]: (prev[activePlugin.id] ?? 0) + 1
        }))
      }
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

  const railVisible = embedded ? false : shouldShowPluginDockRail(plugins.length, isExpanded)

  return (
    <>
      <aside
        className={`plugin-dock ${railVisible ? '' : 'is-rail-hidden'} ${embedded ? 'is-embedded' : ''}`}
        aria-label="全局插件栏"
      >
        {/* Left drag-to-resize handle (visible only when expanded in standalone mode) */}
        {!embedded && isExpanded && !isRemoteRestricted && (
          <div
            className={`plugin-dock-resizer ${resizing ? 'resizing' : ''}`}
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="调整全局插件栏宽度（双击或按 Home 复位）"
            aria-valuenow={Math.round(renderedDrawerWidth || dockSettings.width)}
            aria-valuemin={PLUGIN_DOCK_MIN_WIDTH}
            aria-valuemax={PLUGIN_DOCK_MAX_WIDTH}
            onMouseDown={handleStartResize}
            onDoubleClick={() => void setWidth(PLUGIN_DOCK_DEFAULT_WIDTH, true)}
            onKeyDown={handlePluginResizerKeyDown}
            title={`左右拖拽调整全局插件栏宽度（${PLUGIN_DOCK_MIN_WIDTH}–${PLUGIN_DOCK_MAX_WIDTH}px），双击或按 Home 复位 ${PLUGIN_DOCK_DEFAULT_WIDTH}px`}
          />
        )}

        {/* Expandable Panel — kept mounted when collapsed with width: 0 so active <webview> never reloads */}
        <section
          ref={panelRef}
          className={`plugin-dock-panel ${isExpanded ? 'expanded' : 'collapsed'} ${
            isNarrowDrawer ? 'is-narrow' : ''
          } ${isUltraNarrowDrawer ? 'is-ultra-narrow' : ''}`}
          style={
            embedded
              ? { width: '100%' }
              : { width: isExpanded ? `var(--plugin-dock-w, ${dockSettings.width}px)` : 0 }
          }
          aria-hidden={!isExpanded}
        >
          <div
            className="plugin-dock-panel-inner"
            style={
              embedded
                ? { width: '100%' }
                : {
                    width: isExpanded ? `var(--plugin-dock-w, ${dockSettings.width}px)` : dockSettings.width
                  }
            }
          >
            <div className="panel-header plugin-panel-header">
              <div className="plugin-panel-title">
                {isRemoteRestricted ? (
                  <>
                    <Plug size={15} />
                    <strong className="ellipsis">全局插件栏（远程只读）</strong>
                  </>
                ) : activePlugin ? (
                  <>
                    <span className="plugin-header-icon">{renderPluginIcon(activePlugin.icon, 15)}</span>
                    <strong className="ellipsis" title={activePlugin.name}>
                      {activePlugin.name}
                    </strong>
                    {isNarrowDrawer ? (
                      <span
                        className={`plugin-header-dot ${activeIndicator}`}
                        title={`${formatIndicatorLabel(activeIndicator)}${
                          activeWebviewStatus?.loadError ? `：${activeWebviewStatus.loadError}` : ''
                        }`}
                      />
                    ) : (
                      <span
                        className={`badge plugin-status-${activeIndicator}`}
                        title={
                          activeWebviewStatus?.loadError ??
                          `${formatIndicatorLabel(activeIndicator)} · ${activeState?.partition ?? ''}`
                        }
                      >
                        {formatIndicatorLabel(activeIndicator)}
                      </span>
                    )}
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
                      type="button"
                      className="ghost plugin-nav-secondary"
                      title={activeWebviewStatus?.canGoBack ? '后退' : '无上一页历史'}
                      disabled={!activeWebviewStatus?.canGoBack}
                      onClick={() => handleWebviewAction('back')}
                    >
                      <ArrowLeft size={13} />
                    </button>
                    <button
                      type="button"
                      className="ghost plugin-nav-secondary"
                      title={activeWebviewStatus?.canGoForward ? '前进' : '无下一页历史'}
                      disabled={!activeWebviewStatus?.canGoForward}
                      onClick={() => handleWebviewAction('forward')}
                    >
                      <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      className="ghost plugin-nav-secondary"
                      title={activeWebviewStatus?.crashed ? '重建崩溃沙箱并重载' : '刷新插件'}
                      onClick={() => handleWebviewAction('reload')}
                    >
                      <RotateCw
                        size={13}
                        className={activeWebviewStatus?.loading ? 'spin' : undefined}
                      />
                    </button>
                    <button
                      type="button"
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
                      type="button"
                      className="primary"
                      style={{ fontSize: 11, padding: '2px 7px' }}
                      onClick={() => void activatePlugin(activePlugin.id)}
                    >
                      唤醒
                    </button>
                  )}
                {!isRemoteRestricted && activePlugin && (
                  <button
                    type="button"
                    className="ghost"
                    title="配置此插件"
                    onClick={() => openManageModal(activePlugin.id)}
                  >
                    <Settings2 size={13} />
                  </button>
                )}
              </div>
            </div>

            {embedded && !isRemoteRestricted && (
              <div className="plugin-embedded-switcher" role="tablist" aria-label="已启用插件列表">
                <div className="plugin-embedded-switcher-scroll">
                  {plugins
                    .filter((p) => p.enabled)
                    .map((plugin) => {
                      const st = runtimeStates[plugin.id]
                      const indicator = derivePluginRailIndicator(
                        st?.status,
                        webviewStatusById[plugin.id]
                      )
                      const isActive = dockSettings.activePluginId === plugin.id
                      return (
                        <button
                          key={plugin.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          className={`plugin-embedded-pill ${isActive ? 'active' : ''}`}
                          title={plugin.name}
                          onClick={() => void selectPlugin(plugin.id)}
                        >
                          <span className="plugin-header-icon">
                            {renderPluginIcon(plugin.icon, 13)}
                          </span>
                          <span className="ellipsis">{plugin.name}</span>
                          <span className={`plugin-header-dot ${indicator}`} />
                        </button>
                      )
                    })}
                </div>
                <button
                  type="button"
                  className="ghost plugin-embedded-manage-btn"
                  title="添加或管理全局插件"
                  onClick={() => openManageModal(null)}
                >
                  <Plus size={13} />
                  <span>管理</span>
                </button>
              </div>
            )}

            {error && (
              <div className="plugin-dock-error">
                <span className="ellipsis" title={error}>
                  {error}
                </span>
                <button type="button" className="ghost" onClick={clearError}>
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
                        remountSignal={remountSignalById[plugin.id] ?? 0}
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
                      <button type="button" onClick={() => openManageModal(null)}>
                        <Plus size={14} />
                        {plugins.length === 0 ? '添加第一个插件' : '管理全局插件'}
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
                          type="button"
                          className="primary"
                          onClick={() => void activatePlugin(activePlugin.id)}
                        >
                          <Play size={13} />
                          立即唤醒插件
                        </button>
                        <button type="button" onClick={() => openManageModal(activePlugin.id)}>
                          编辑配置
                        </button>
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
                      <button type="button" onClick={() => openManageModal(activePlugin.id)}>
                        打开插件管理
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>

        {/* Far-Right Fixed Icon Rail (Hidden in embedded RightWorkbench mode) */}
        {!embedded && (
        <>
        <nav className="plugin-dock-rail" aria-label="全局插件快捷栏">
          <div className="plugin-rail-top">
            <button
              type="button"
              className="plugin-rail-btn"
              title={isExpanded ? '折叠全局插件面板（保留活跃插件状态）' : '展开全局插件面板'}
              aria-label={isExpanded ? '折叠全局插件面板' : '展开全局插件面板'}
              onClick={handleToggleCollapse}
            >
              {isExpanded ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
            </button>
          </div>

          <div className="plugin-rail-list">
            {railPlugins.map((plugin) => {
              const st = runtimeStates[plugin.id]
              const wvStatus = webviewStatusById[plugin.id]
              const indicator: PluginRailIndicator = isRemoteRestricted
                ? plugin.enabled
                  ? 'hibernated'
                  : 'disabled'
                : derivePluginRailIndicator(st?.status, wvStatus)
              const isSelected = !isRemoteRestricted && isExpanded && dockSettings.activePluginId === plugin.id
              const isActive = !isRemoteRestricted && st?.status === 'active'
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
                    type="button"
                    className={`plugin-rail-btn ${isSelected ? 'selected' : ''} ${
                      isActive ? 'running' : ''
                    }`}
                    title={
                      isRemoteRestricted
                        ? `${plugin.name}（远程模式下本地插件 <webview> 不可用，点击查看说明）`
                        : `${plugin.name}（${formatIndicatorLabel(indicator)}${
                            wvStatus?.loadError ? `：${wvStatus.loadError}` : ''
                          } · 拖拽可排序）`
                    }
                    onClick={() =>
                      isRemoteRestricted ? setRemoteExpanded(true) : void selectPlugin(plugin.id)
                    }
                  >
                    {renderPluginIcon(plugin.icon, 17)}
                    <span className={`plugin-rail-dot ${indicator}`} />
                    <span className="plugin-rail-grip" aria-hidden="true">
                      <GripVertical size={9} />
                    </span>
                  </button>
                </div>
              )
            })}
          </div>

          <div className="plugin-rail-bottom">
            {unpinnedPlugins.length > 0 && (
              <button
                ref={unpinnedTriggerRef}
                type="button"
                className={`plugin-rail-btn ${unpinnedMenuOpen ? 'selected' : ''}`}
                disabled={isRemoteRestricted}
                title={
                  isRemoteRestricted
                    ? caps.localPluginWebviewReason ?? '远程模式下不可操控主机插件'
                    : `未固定插件快捷列表（${unpinnedPlugins.length} 个）`
                }
                aria-label="未固定插件快捷列表"
                aria-expanded={unpinnedMenuOpen}
                onClick={() => setUnpinnedMenuOpen((v) => !v)}
              >
                <ListFilter size={15} />
                <span className="plugin-rail-count muted">{unpinnedPlugins.length}</span>
              </button>
            )}
            <button
              type="button"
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
              type="button"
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

        {/* Unpinned Plugins Quick List Popover */}
        {unpinnedMenuOpen && !isRemoteRestricted && unpinnedPlugins.length > 0 && (
          <div
            ref={unpinnedPopoverRef}
            className="plugin-unpinned-popover"
            role="menu"
            aria-label="未固定插件快捷列表"
          >
            <div className="plugin-unpinned-popover-head">
              <span>未固定插件（{unpinnedPlugins.length}）</span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11, padding: '2px 6px' }}
                onClick={() => {
                  setUnpinnedMenuOpen(false)
                  openManageModal(null)
                }}
              >
                管理
              </button>
            </div>
            <div className="plugin-unpinned-popover-list">
              {unpinnedPlugins.map((plugin) => {
                const st = runtimeStates[plugin.id]
                const indicator = derivePluginRailIndicator(st?.status, webviewStatusById[plugin.id])
                return (
                  <div key={plugin.id} className="plugin-unpinned-row">
                    <button
                      type="button"
                      className="plugin-unpinned-open-btn"
                      onClick={() => {
                        setUnpinnedMenuOpen(false)
                        void selectPlugin(plugin.id)
                      }}
                    >
                      <span className="plugin-header-icon">{renderPluginIcon(plugin.icon, 14)}</span>
                      <span className="ellipsis">{plugin.name}</span>
                      <span className={`plugin-header-dot ${indicator}`} title={formatIndicatorLabel(indicator)} />
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      title="固定到图标轨"
                      onClick={() => void updatePlugin(plugin.id, { pinned: true })}
                    >
                      <Pin size={12} />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
        </>
        )}
      </aside>

      {!isRemoteRestricted && (
        <PluginManageModal
          open={manageModalOpen}
          editingPluginId={editingPluginId}
          plugins={plugins}
          runtimeStates={runtimeStates}
          webviewStatusById={webviewStatusById}
          autoHibernateMinutes={dockSettings.autoHibernateMinutes}
          dockWidth={dockSettings.width}
          onClose={closeManageModal}
        />
      )}
    </>
  )
})

GlobalPluginDock.displayName = 'GlobalPluginDock'
