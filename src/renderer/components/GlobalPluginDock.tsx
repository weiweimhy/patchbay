import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/11-plugins-usage-remote.css'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  GripVertical,
  ListFilter,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Play,
  Plug,
  Plus,
  RotateCw,
  Settings2,
  Shield,
  X
} from 'lucide-react'
import { useLayoutStore } from '../stores/layoutStore'
import { usePluginDockStore } from '../stores/pluginDockStore'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import type { ElectronWebviewElement } from '../types/webview'
import { pushModalEscape } from '../utils/modalEscapeStack'
import { computeMaxDraggablePaneWidth, computeResizerKeyAction } from '../utils/layoutClamp'
import {
  clampPluginDockWidth,
  derivePluginRailIndicator,
  getMountedWebviewEntries,
  getUnpinnedEnabledPlugins,
  getVisibleRailPlugins,
  isNarrowPluginDrawer,
  isUltraNarrowPluginDrawer,
  PLUGIN_DOCK_DEFAULT_WIDTH,
  PLUGIN_DOCK_MAX_WIDTH,
  PLUGIN_DOCK_MIN_WIDTH,
  pruneWebviewStatusMap,
  reorderPluginIds,
  shouldCloseUnpinnedMenu,
  shouldShowPluginDockRail,
  type PluginRailIndicator
} from '../utils/pluginDockHelpers'
import { PluginWebviewSlot, type WebviewStatusInfo } from './plugins/PluginWebviewSlot'
import { PluginManageModal } from './plugins/PluginManageModal'
import { formatIndicatorLabel, renderPluginIcon } from './plugins/pluginIcons'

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
