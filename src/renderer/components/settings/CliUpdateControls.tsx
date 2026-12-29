import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Info,
  RefreshCw,
  Terminal
} from 'lucide-react'
import type { CliRemoteUpdateItem, CliUpdatesCheckResult } from '@shared/types'
import { openExternalHref } from '../../hooks/markdownLink'
import { useChatStore } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { useLayoutStore } from '../../stores/layoutStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'

export interface CliUpdateControlsProps {
  isReadOnlyRemote: boolean
  disabledReason?: string | null
  hostSessionKey: string
  onRefreshProbe?: () => Promise<void>
}

export const CliUpdateControls: React.FC<CliUpdateControlsProps> = ({
  isReadOnlyRemote,
  disabledReason,
  hostSessionKey,
  onRefreshProbe
}) => {
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<CliUpdatesCheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)
  const [launchingEngine, setLaunchingEngine] = useState<'codex' | 'agy' | 'workbuddy' | null>(null)

  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hostSessionKeyRef = useRef(hostSessionKey)
  hostSessionKeyRef.current = hostSessionKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    reqSeqRef.current += 1
    setResult(null)
    setError(null)
    setChecking(false)
  }, [hostSessionKey])

  const handleCheckCliUpdates = useCallback(async () => {
    if (isReadOnlyRemote || checking) return
    const reqSeq = ++reqSeqRef.current
    const hostKey = hostSessionKeyRef.current
    setChecking(true)
    setError(null)
    try {
      const next = await transport.checkCliUpdates()
      if (!mountedRef.current || reqSeq !== reqSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setResult(next)
      if (onRefreshProbe) {
        void onRefreshProbe().catch(() => undefined)
      }
    } catch (err) {
      if (!mountedRef.current || reqSeq !== reqSeqRef.current || hostKey !== hostSessionKeyRef.current) {
        return
      }
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeq === reqSeqRef.current && hostKey === hostSessionKeyRef.current) {
        setChecking(false)
      }
    }
  }, [isReadOnlyRemote, checking, onRefreshProbe])

  const handleCopyCommand = useCallback(async (cmd: string) => {
    const ok = await copyToClipboard(cmd)
    if (!ok) {
      pushToast({
        id: 'cli-upgrade-copy-error',
        tone: 'error',
        message: '剪贴板写入受限，请手动复制升级命令',
        durationMs: 2600
      })
      return
    }
    setCopiedCmd(cmd)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      if (mountedRef.current) setCopiedCmd(null)
    }, 1800)
  }, [])

  const handleRunInTerminal = useCallback(
    async (item: CliRemoteUpdateItem) => {
      if (isReadOnlyRemote || launchingEngine) return
      const ws = useWorkspaceStore.getState()
      const sendingBySession = useChatStore.getState().sendingBySession
      const activeEngineSessions = ws.sessions.filter(
        (s) => s.engine === item.name && sendingBySession[s.id]
      )
      const targetProjectId = ws.selectedProjectId ?? ws.projects[0]?.id ?? null

      if (!targetProjectId) {
        await handleCopyCommand(item.upgradeCommand)
        pushToast({
          id: 'cli-upgrade-no-project',
          tone: 'info',
          message: `当前无已打开项目，已复制命令「${item.upgradeCommand}」到剪贴板，请在外部终端执行`,
          durationMs: 3600
        })
        return
      }

      const details: string[] = [
        `即将在当前项目集成终端新建标签并执行：${item.upgradeCommand}`,
        'Patchbay 绝不会在后台静默升级 CLI，整个过程在可见终端中执行以便核查输出。'
      ]
      if (activeEngineSessions.length > 0) {
        details.unshift(
          `警告：当前有 ${activeEngineSessions.length} 个正在运行的 ${item.name.toUpperCase()} 会话，升级可能重启后台服务并中断进行中的任务！`
        )
      }

      const confirmed = await confirmAction({
        title: `在终端手动升级 ${item.name.toUpperCase()} CLI？`,
        message:
          activeEngineSessions.length > 0
            ? `检测到活跃的 ${item.name.toUpperCase()} 会话，建议等待回合完成后再升级。仍要立即执行吗？`
            : `确认在集成终端中执行「${item.upgradeCommand}」吗？`,
        details,
        confirmLabel: activeEngineSessions.length > 0 ? '仍要执行升级' : '在终端执行',
        tone: activeEngineSessions.length > 0 ? 'danger' : 'primary'
      })
      if (!confirmed || !mountedRef.current) return

      setLaunchingEngine(item.name)
      try {
        useLayoutStore.getState().ensureRightVisible()
        const wb = useWorkbenchStore.getState()
        const term = await wb.createTerminal(targetProjectId, {
          title: `升级 ${item.name.toUpperCase()}`
        })
        wb.setActiveTab(targetProjectId, 'builtin:terminal')
        ws.setSettingsOpen(false)
        window.setTimeout(() => {
          void transport.writeTerminal(term.terminalId, `${item.upgradeCommand}\r`).catch(() => undefined)
        }, 350)
      } catch (err) {
        pushToast({
          id: 'cli-upgrade-terminal-error',
          tone: 'error',
          message: `打开终端失败：${err instanceof Error ? err.message : String(err)}`,
          durationMs: 3200
        })
      } finally {
        if (mountedRef.current) setLaunchingEngine(null)
      }
    },
    [isReadOnlyRemote, launchingEngine, handleCopyCommand]
  )

  const renderItem = (item: CliRemoteUpdateItem) => {
    const isCodexUpdate = item.remoteStatus === 'update-available'
    const isUpToDate = item.remoteStatus === 'up-to-date'
    const isOutdatedCompat = item.compatibility === 'outdated'

    return (
      <div key={item.name} className="cli-update-row">
        <div className="cli-update-row-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong>{item.name.toUpperCase()}</strong>
            {item.currentVersion && <span className="badge">本机 {item.currentVersion}</span>}
            {item.minRecommendedVersion && (
              <span className={`badge ${isOutdatedCompat ? 'warn' : ''}`}>
                基线 &gt;= {item.minRecommendedVersion}
              </span>
            )}
            {isCodexUpdate && item.latestVersion && (
              <span className="badge app-update-badge-new">
                <ArrowUpCircle size={11} />
                最新 {item.latestVersion}
              </span>
            )}
            {isUpToDate && (
              <span className="badge app-update-badge-ok">
                <CheckCircle2 size={11} />
                已是最新
              </span>
            )}
            {item.remoteStatus === 'unsupported' && (
              <span className="badge">
                <Info size={11} />
                仅本地基线检查
              </span>
            )}
            {item.remoteStatus === 'error' && <span className="badge danger">远端查询失败</span>}
          </div>

          <div className="cli-update-row-actions">
            <button
              type="button"
              className="ghost"
              onClick={() => void handleCopyCommand(item.upgradeCommand)}
              title={`复制命令：${item.upgradeCommand}`}
            >
              {copiedCmd === item.upgradeCommand ? <Check size={12} /> : <Copy size={12} />}
              <code>{item.upgradeCommand}</code>
            </button>
            <button
              type="button"
              className="ghost"
              disabled={isReadOnlyRemote || launchingEngine !== null}
              title={
                isReadOnlyRemote
                  ? disabledReason ?? '远端只读模式不可执行本机终端升级'
                  : `在集成终端中手动运行 ${item.upgradeCommand}`
              }
              onClick={() => void handleRunInTerminal(item)}
            >
              <Terminal size={12} />
              终端升级
            </button>
            {item.releaseUrl && (
              <button
                type="button"
                className="ghost"
                title="在浏览器中查看官方 Releases"
                onClick={() => openExternalHref(item.releaseUrl!)}
              >
                <ExternalLink size={12} />
                Releases
              </button>
            )}
          </div>
        </div>
        <div className="cli-update-row-msg">{item.message}</div>
      </div>
    )
  }

  return (
    <div className="cli-update-controls">
      <div className="cli-update-controls-bar">
        <span className="cli-update-controls-hint">
          仅手动按需只读查询 <code>codex</code> / <code>workbuddy</code> 最新发行版并核对本地协议基线，绝不后台静默升级 CLI。
        </span>
        <button
          type="button"
          disabled={isReadOnlyRemote || checking}
          title={
            isReadOnlyRemote
              ? disabledReason ?? '远端只读模式不可检查本机 CLI 新版'
              : '按需查询 codex / workbuddy 官方最新发行版并复核协议兼容基线'
          }
          onClick={() => void handleCheckCliUpdates()}
        >
          <RefreshCw size={12} className={checking ? 'spin' : undefined} />
          {checking ? '检查 CLI 新版中…' : '检查 CLI 新版'}
        </button>
      </div>

      {error && (
        <div className="settings-inline-notice error" role="alert" style={{ marginTop: 8 }}>
          <AlertTriangle size={13} />
          <span>检查 CLI 新版失败：{error}</span>
        </div>
      )}

      {result && (
        <div className="cli-update-result-card">
          {renderItem(result.codex)}
          {renderItem(result.agy)}
          {result.workbuddy && renderItem(result.workbuddy)}
        </div>
      )}
    </div>
  )
}
