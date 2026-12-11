import React, { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { GlobalPlugin, GlobalPluginState } from '@shared/types'
import type { ElectronWebviewElement, WebviewDidFailLoadEvent } from '../../types/webview'

export interface WebviewStatusInfo {
  loading: boolean
  loadError: string | null
  crashed: boolean
  canGoBack: boolean
  canGoForward: boolean
}

export interface PluginWebviewSlotProps {
  plugin: GlobalPlugin
  state: GlobalPluginState
  isVisible: boolean
  remountSignal: number
  onRegisterRef: (pluginId: string, el: ElectronWebviewElement | null) => void
  onStatusChange: (pluginId: string, info: WebviewStatusInfo) => void
  onHibernate: (pluginId: string) => void
}

export const PluginWebviewSlot: React.FC<PluginWebviewSlotProps> = React.memo(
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
