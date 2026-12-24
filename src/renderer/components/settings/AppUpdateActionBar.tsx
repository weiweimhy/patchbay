import React, { useCallback, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Loader2,
  RotateCcw,
  ShieldCheck,
  X
} from 'lucide-react'
import { formatBytes } from '@shared/runtimeGuards'
import type { AppUpdateCheckResult } from '@shared/types'
import { openExternalHref } from '../../hooks/markdownLink'
import { useChatStore } from '../../stores/chatStore'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import {
  computeDownloadPercent,
  countActiveSessionsForUpdate,
  formatInstallKindSummary,
  isDownloadMatchingRelease
} from '../../utils/appUpdateUiHelpers'

const FALLBACK_RELEASES_URL = 'https://github.com/weiweimhy/patchbay/releases'

export {
  computeDownloadPercent,
  countActiveSessionsForUpdate,
  formatInstallKindSummary,
  isDownloadMatchingRelease
}

export interface AppUpdateActionBarProps {
  appUpdate: AppUpdateCheckResult | null
  isReadOnlyRemote: boolean
  compact?: boolean
}

export const AppUpdateActionBar: React.FC<AppUpdateActionBarProps> = ({
  appUpdate,
  isReadOnlyRemote,
  compact = false
}) => {
  const {
    appUpdateDownload,
    downloadAppUpdate,
    cancelAppUpdateDownload,
    installDownloadedAppUpdate
  } = useWorkspaceStore(
    useShallow((s) => ({
      appUpdateDownload: s.appUpdateDownload,
      downloadAppUpdate: s.downloadAppUpdate,
      cancelAppUpdateDownload: s.cancelAppUpdateDownload,
      installDownloadedAppUpdate: s.installDownloadedAppUpdate
    }))
  )

  const [startingDownload, setStartingDownload] = useState(false)
  const [startingInstall, setStartingInstall] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const downloadAttemptRef = useRef(0)

  const isMatchingVersion = isDownloadMatchingRelease(appUpdateDownload, appUpdate)
  const activeState = isMatchingVersion ? appUpdateDownload : null
  const phase = activeState?.phase ?? 'idle'
  const canAutoInstall = !isReadOnlyRemote && appUpdateDownload?.canAutoInstall === true
  const percent = computeDownloadPercent(activeState)

  const handleOpenGitHub = useCallback(() => {
    openExternalHref(appUpdate?.releaseUrl || FALLBACK_RELEASES_URL)
  }, [appUpdate?.releaseUrl])

  const handleDownload = useCallback(async () => {
    if (isReadOnlyRemote || startingDownload || startingInstall) return
    const attempt = ++downloadAttemptRef.current
    setLocalError(null)
    setStartingDownload(true)
    try {
      const next = await downloadAppUpdate()
      if (attempt !== downloadAttemptRef.current) return
      if (next?.phase === 'error' && next.errorMessage) {
        setLocalError(next.errorMessage)
      }
    } catch (err) {
      if (attempt !== downloadAttemptRef.current) return
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      if (attempt === downloadAttemptRef.current) {
        setStartingDownload(false)
      }
    }
  }, [isReadOnlyRemote, startingDownload, startingInstall, downloadAppUpdate])

  const handleCancel = useCallback(async () => {
    if (isReadOnlyRemote) return
    downloadAttemptRef.current += 1
    setLocalError(null)
    setStartingDownload(false)
    try {
      await cancelAppUpdateDownload()
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    }
  }, [isReadOnlyRemote, cancelAppUpdateDownload])

  const handleInstall = useCallback(async () => {
    if (isReadOnlyRemote || startingInstall) return
    setLocalError(null)

    const chatState = useChatStore.getState()
    const workspaceState = useWorkspaceStore.getState()
    const activeCount = countActiveSessionsForUpdate({
      sessions: workspaceState.sessions,
      sendingBySession: chatState.sendingBySession,
      approvalsBySession: chatState.approvalsBySession
    })
    let confirmedActiveTasks = false
    if (activeCount > 0) {
      const installModeNote =
        appUpdateDownload?.installKind === 'portable'
          ? '原地替换当前便携版程序并自动重启'
          : '静默覆盖安装新版本并自动重启'
      const confirmed = await confirmAction({
        title: '确认退出并安装更新？',
        message: `当前仍有 ${activeCount} 个会话正在运行或等待审批。继续更新将立即退出 Patchbay 并中断运行中的任务，随后${installModeNote}。`,
        confirmLabel: '强制退出并更新',
        cancelLabel: '稍后更新',
        tone: 'danger'
      })
      if (!confirmed) return
      confirmedActiveTasks = true
    }

    setStartingInstall(true)
    try {
      const result = await installDownloadedAppUpdate({ confirmedActiveTasks })
      if (!result.started) {
        if (result.error) {
          setLocalError(result.error)
        }
        return
      }
      pushToast({
        id: 'app-update-installing',
        tone: 'info',
        message: '正在退出并安装更新，完成后将自动重新启动 Patchbay…',
        durationMs: 6000
      })
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingInstall(false)
    }
  }, [isReadOnlyRemote, startingInstall, appUpdateDownload?.installKind, installDownloadedAppUpdate])

  const installHint = useMemo(() => {
    if (isReadOnlyRemote) return null
    if (!appUpdateDownload) return null
    return formatInstallKindSummary(appUpdateDownload.installKind)
  }, [isReadOnlyRemote, appUpdateDownload])

  const displayedError = localError || (phase === 'error' ? activeState?.errorMessage ?? null : null)

  return (
    <div className={`app-update-installer-panel ${compact ? 'is-compact' : ''}`}>
      {installHint && (
        <div className="app-update-install-mode-hint">
          <span>更新方式：{installHint}</span>
        </div>
      )}

      {(phase === 'downloading' || phase === 'verifying') && activeState && (
        <div className="app-update-progress-wrap" role="status" aria-live="polite">
          <div className="app-update-progress-meta">
            <span>
              {phase === 'verifying'
                ? '正在校验 SHA-256 完整性…'
                : `正在下载 ${activeState.assetName ?? '安装包'}…`}
            </span>
            <span className="app-update-progress-numbers">
              {phase === 'downloading' && (
                <>
                  {formatBytes(activeState.downloadedBytes)}
                  {activeState.totalBytes ? ` / ${formatBytes(activeState.totalBytes)}` : ''}
                  {percent !== null ? ` (${percent}%)` : ''}
                  {activeState.bytesPerSecond > 0
                    ? ` · ${formatBytes(activeState.bytesPerSecond)}/s`
                    : ''}
                </>
              )}
              {phase === 'verifying' && '100%'}
            </span>
          </div>
          <div className="app-update-progress-track">
            <div
              className={`app-update-progress-fill ${
                phase === 'verifying' || percent === null ? 'is-indeterminate' : ''
              }`}
              style={{ width: percent !== null ? `${percent}%` : '40%' }}
            />
          </div>
        </div>
      )}

      {phase === 'ready' && activeState?.verified && (
        <div className="app-update-verified-banner" role="status">
          <ShieldCheck size={14} />
          <span>
            安装包已完成下载与 SHA-256 完整性校验
            {activeState.sha256Actual ? `（${activeState.sha256Actual.slice(0, 12)}…）` : ''}
            ，点击下方按钮立即退出并更新。
          </span>
        </div>
      )}

      {phase === 'installing' && (
        <div className="app-update-verified-banner" role="status">
          <Loader2 size={14} className="spin" />
          <span>正在启动更新程序并安全退出当前进程，完成后将自动重启…</span>
        </div>
      )}

      {displayedError && (
        <div className="settings-inline-notice error" role="alert">
          <AlertTriangle size={13} />
          <span>{displayedError}</span>
        </div>
      )}

      {!isReadOnlyRemote &&
        appUpdateDownload &&
        !appUpdateDownload.canAutoInstall &&
        appUpdateDownload.unsupportedReason && (
          <div className="app-update-unsupported-note">
            <span>{appUpdateDownload.unsupportedReason}</span>
          </div>
        )}

      <div className="app-update-action-row">
        {canAutoInstall && (phase === 'idle' || phase === 'error') && (
          <button
            type="button"
            className="primary"
            disabled={startingDownload || startingInstall}
            onClick={() => void handleDownload()}
          >
            {startingDownload ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
            {phase === 'error' ? '重试下载更新' : '立即下载更新'}
          </button>
        )}

        {canAutoInstall && (phase === 'downloading' || phase === 'verifying') && (
          <button
            type="button"
            className="ghost"
            disabled={phase === 'verifying'}
            onClick={() => void handleCancel()}
          >
            <X size={13} />
            取消下载
          </button>
        )}

        {canAutoInstall && phase === 'ready' && (
          <button
            type="button"
            className="primary app-update-install-btn"
            disabled={startingInstall}
            onClick={() => void handleInstall()}
          >
            {startingInstall ? <Loader2 size={13} className="spin" /> : <RotateCcw size={13} />}
            立即退出并更新
          </button>
        )}

        {canAutoInstall && phase === 'installing' && (
          <button type="button" className="primary" disabled>
            <Loader2 size={13} className="spin" />
            正在更新…
          </button>
        )}

        <button
          type="button"
          className={canAutoInstall ? 'ghost' : 'primary'}
          onClick={handleOpenGitHub}
        >
          <ExternalLink size={12} />
          {canAutoInstall ? '手动去 GitHub 下载' : '前往 GitHub 下载'}
        </button>
      </div>
    </div>
  )
}
