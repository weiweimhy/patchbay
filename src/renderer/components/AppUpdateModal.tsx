import React, { useCallback, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowRight,
  ArrowUpCircle,
  ExternalLink,
  RefreshCw,
  Settings,
  SkipForward,
  Undo2,
  X
} from 'lucide-react'
import { openExternalHref } from '../hooks/markdownLink'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { ModalShell } from './ModalShell'
import { AppUpdateActionBar } from './settings/AppUpdateActionBar'

const FALLBACK_RELEASES_URL = 'https://github.com/weiweimhy/patchbay/releases'

function formatPublishedDate(raw: string | null): string | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return null
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return null
  }
}

export const AppUpdateModal: React.FC = () => {
  const {
    updateModalOpen,
    setUpdateModalOpen,
    appUpdate,
    checkingAppUpdate,
    appUpdateDownload,
    settings,
    checkAppUpdates,
    refreshAppUpdateStatus,
    refreshAppUpdateDownloadState,
    updateSettings,
    openSettingsSection
  } = useWorkspaceStore(
    useShallow((s) => ({
      updateModalOpen: s.updateModalOpen,
      setUpdateModalOpen: s.setUpdateModalOpen,
      appUpdate: s.appUpdate,
      checkingAppUpdate: s.checkingAppUpdate,
      appUpdateDownload: s.appUpdateDownload,
      settings: s.settings,
      checkAppUpdates: s.checkAppUpdates,
      refreshAppUpdateStatus: s.refreshAppUpdateStatus,
      refreshAppUpdateDownloadState: s.refreshAppUpdateDownloadState,
      updateSettings: s.updateSettings,
      openSettingsSection: s.openSettingsSection
    }))
  )
  const caps = useRemoteCapabilities()
  const isReadOnlyRemote = caps.isRemote
  const [updatingSkip, setUpdatingSkip] = useState(false)

  useEffect(() => {
    if (!updateModalOpen) return
    void refreshAppUpdateStatus()
    if (!isReadOnlyRemote) {
      void refreshAppUpdateDownloadState()
    }
  }, [updateModalOpen, isReadOnlyRemote, refreshAppUpdateStatus, refreshAppUpdateDownloadState])

  const handleClose = useCallback(() => {
    setUpdateModalOpen(false)
  }, [setUpdateModalOpen])

  const handleRecheck = useCallback(async () => {
    if (isReadOnlyRemote || checkingAppUpdate) return
    try {
      await checkAppUpdates({
        force: true,
        includePrerelease: settings?.updates?.includePrerelease === true
      })
    } catch {
      // Error surfaced via appUpdate.errorMessage
    }
  }, [isReadOnlyRemote, checkingAppUpdate, checkAppUpdates, settings?.updates?.includePrerelease])

  const handleSetSkippedVersion = useCallback(
    async (version: string | null) => {
      if (isReadOnlyRemote || updatingSkip) return
      setUpdatingSkip(true)
      try {
        const current = settings?.updates ?? {
          autoCheckEnabled: true,
          includePrerelease: false,
          skippedVersion: null
        }
        await updateSettings({
          updates: {
            ...current,
            skippedVersion: version
          }
        })
        if (version) {
          setUpdateModalOpen(false)
        }
      } finally {
        setUpdatingSkip(false)
      }
    },
    [isReadOnlyRemote, updatingSkip, settings?.updates, updateSettings, setUpdateModalOpen]
  )

  const handleOpenSettings = useCallback(() => {
    setUpdateModalOpen(false)
    openSettingsSection('general', 'section-app-updates')
  }, [setUpdateModalOpen, openSettingsSection])

  const publishedDate = formatPublishedDate(appUpdate?.publishedAt ?? null)
  const isDownloading = appUpdateDownload?.phase === 'downloading'
  const isInstalling = appUpdateDownload?.phase === 'installing'

  return (
    <ModalShell
      open={updateModalOpen}
      onClose={handleClose}
      ariaLabelledBy="app-update-modal-title"
      busy={isInstalling}
      cardClassName="app-update-modal-card"
    >
      <div className="app-update-modal-head">
        <div className="app-update-modal-title-wrap">
          <ArrowUpCircle size={18} className="app-update-modal-icon" />
          <div>
            <h2 id="app-update-modal-title" className="app-update-modal-title">
              {appUpdate?.latestVersion
                ? `发现 Patchbay 新版本 v${appUpdate.latestVersion}`
                : 'Patchbay 应用更新'}
            </h2>
            <div className="app-update-modal-subtitle">
              {appUpdate ? (
                <>
                  <span>v{appUpdate.currentVersion}</span>
                  {appUpdate.latestVersion && (
                    <>
                      <ArrowRight size={11} />
                      <strong>v{appUpdate.latestVersion}</strong>
                    </>
                  )}
                  {appUpdate.prerelease && <span className="badge">预发布</span>}
                  {publishedDate && <span>· 发布于 {publishedDate}</span>}
                </>
              ) : (
                <span>检查 GitHub Releases 最新发行版</span>
              )}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn ghost"
          aria-label="关闭更新窗口"
          title={isDownloading ? '关闭窗口（下载将在后台继续）' : '关闭'}
          disabled={isInstalling}
          onClick={handleClose}
        >
          <X size={15} />
        </button>
      </div>

      <div className="app-update-modal-body">
        {appUpdate?.releaseNotes && (
          <div className="app-update-modal-notes-section">
            <div className="app-update-modal-notes-head">
              <span>更新日志（{appUpdate.releaseName || appUpdate.releaseTag}）</span>
              <button
                type="button"
                className="ghost app-update-modal-link-btn"
                onClick={() => openExternalHref(appUpdate.releaseUrl || FALLBACK_RELEASES_URL)}
              >
                <ExternalLink size={11} />
                GitHub 完整日志
              </button>
            </div>
            <pre className="app-update-release-notes app-update-modal-notes">
              {appUpdate.releaseNotes}
            </pre>
          </div>
        )}

        <AppUpdateActionBar appUpdate={appUpdate} isReadOnlyRemote={isReadOnlyRemote} />

        {isDownloading && (
          <p className="app-update-modal-bg-hint">
            提示：可以随时关闭此窗口继续工作，下载会在后台继续并在状态栏实时显示进度。
          </p>
        )}
      </div>

      <div className="app-update-modal-footer">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {!isReadOnlyRemote && appUpdate?.status === 'update-available' && appUpdate.latestVersion && (
            <button
              type="button"
              className="ghost"
              disabled={updatingSkip || isInstalling}
              onClick={() => void handleSetSkippedVersion(appUpdate.latestVersion)}
            >
              <SkipForward size={12} />
              跳过此版本
            </button>
          )}
          {!isReadOnlyRemote && appUpdate?.status === 'skipped' && (
            <button
              type="button"
              className="ghost"
              disabled={updatingSkip || isInstalling}
              onClick={() => void handleSetSkippedVersion(null)}
            >
              <Undo2 size={12} />
              取消跳过
            </button>
          )}
          {!isReadOnlyRemote && (
            <button
              type="button"
              className="ghost"
              disabled={checkingAppUpdate || isInstalling}
              onClick={() => void handleRecheck()}
            >
              <RefreshCw size={12} className={checkingAppUpdate ? 'spin' : undefined} />
              {checkingAppUpdate ? '检查中…' : '重新检查'}
            </button>
          )}
        </div>
        <button
          type="button"
          className="ghost"
          disabled={isInstalling}
          onClick={handleOpenSettings}
        >
          <Settings size={12} />
          更新设置
        </button>
      </div>
    </ModalShell>
  )
}
