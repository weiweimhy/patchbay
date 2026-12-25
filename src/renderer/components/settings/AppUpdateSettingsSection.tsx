import React, { useCallback, useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  SkipForward,
  Undo2
} from 'lucide-react'
import { formatBytes } from '@shared/runtimeGuards'
import { openExternalHref } from '../../hooks/markdownLink'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { AppUpdateActionBar } from './AppUpdateActionBar'
import { useSettingsDraft } from './SettingsDraftContext'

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

export const AppUpdateSettingsSection: React.FC = () => {
  const { draft, setDraftField, settings, settingsOpen, isReadOnlyRemote, caps, sectionClass } =
    useSettingsDraft()
  const {
    appUpdate,
    checkingAppUpdate,
    checkAppUpdates,
    refreshAppUpdateStatus,
    refreshAppUpdateDownloadState,
    updateSettings
  } = useWorkspaceStore(
    useShallow((s) => ({
      appUpdate: s.appUpdate,
      checkingAppUpdate: s.checkingAppUpdate,
      checkAppUpdates: s.checkAppUpdates,
      refreshAppUpdateStatus: s.refreshAppUpdateStatus,
      refreshAppUpdateDownloadState: s.refreshAppUpdateDownloadState,
      updateSettings: s.updateSettings
    }))
  )
  const [updatingSkip, setUpdatingSkip] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  const autoCheckUpdatesEnabled = settings?.updates?.autoCheckEnabled !== false

  useEffect(() => {
    if (!settingsOpen) return
    void refreshAppUpdateStatus()
    if (!isReadOnlyRemote) {
      void refreshAppUpdateDownloadState()
      if (autoCheckUpdatesEnabled) {
        void checkAppUpdates({ force: false }).catch(() => undefined)
      }
    }
  }, [
    settingsOpen,
    isReadOnlyRemote,
    autoCheckUpdatesEnabled,
    refreshAppUpdateStatus,
    refreshAppUpdateDownloadState,
    checkAppUpdates
  ])

  const handleCheckNow = useCallback(async () => {
    if (isReadOnlyRemote || checkingAppUpdate) return
    setLocalError(null)
    try {
      await checkAppUpdates({
        force: true,
        includePrerelease: draft.updateIncludePrerelease
      })
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err))
    }
  }, [isReadOnlyRemote, checkingAppUpdate, checkAppUpdates, draft.updateIncludePrerelease])

  const handleSetSkippedVersion = useCallback(
    async (version: string | null) => {
      if (isReadOnlyRemote || updatingSkip) return
      setUpdatingSkip(true)
      setLocalError(null)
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
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err))
      } finally {
        setUpdatingSkip(false)
      }
    },
    [isReadOnlyRemote, updatingSkip, settings?.updates, updateSettings]
  )

  const handleOpenReleaseUrl = useCallback((url: string | null) => {
    const target = url || FALLBACK_RELEASES_URL
    openExternalHref(target)
  }, [])

  const skippedVersion = settings?.updates?.skippedVersion ?? appUpdate?.skippedVersion ?? null
  const publishedDate = formatPublishedDate(appUpdate?.publishedAt ?? null)

  return (
    <section
      className={sectionClass('section-app-updates')}
      data-settings-section="section-app-updates"
    >
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">版本与更新（GitHub Releases）</h3>
          <p className="settings-section-desc">
            支持应用内下载、SHA-256 完整性校验与一键更新重启，兼容 Windows NSIS 安装版（静默覆盖）与 Portable 便携版（原地替换）。
          </p>
        </div>
        <div className="app-update-head-actions">
          <button
            type="button"
            disabled={isReadOnlyRemote || checkingAppUpdate}
            title={
              isReadOnlyRemote
                ? caps.hostSettingsReason ?? '仅本机主机可执行检查更新'
                : '立即连接 GitHub Releases 检查最新版本'
            }
            onClick={() => void handleCheckNow()}
          >
            <RefreshCw size={13} className={checkingAppUpdate ? 'spin' : undefined} />
            {checkingAppUpdate ? '检查中…' : '立即检查更新'}
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => handleOpenReleaseUrl(appUpdate?.releaseUrl ?? FALLBACK_RELEASES_URL)}
          >
            <ExternalLink size={13} />
            Releases 页面
          </button>
        </div>
      </div>

      <div className="settings-group-card">
        <div className="settings-row settings-row--stack app-update-status-block">
          <div className="app-update-status-row">
            <div className="app-update-version-badges">
              <span className="badge">
                当前版本：{appUpdate ? `v${appUpdate.currentVersion}` : '已安装'}
              </span>
              {appUpdate?.status === 'up-to-date' && (
                <span className="badge app-update-badge-ok">
                  <CheckCircle2 size={11} />
                  已是最新版本{appUpdate.latestVersion ? ` (v${appUpdate.latestVersion})` : ''}
                </span>
              )}
              {appUpdate?.status === 'update-available' && appUpdate.latestVersion && (
                <span className="badge app-update-badge-new">
                  <ArrowUpCircle size={11} />
                  发现新版本 v{appUpdate.latestVersion}
                  {appUpdate.prerelease ? '（预发布）' : ''}
                </span>
              )}
              {appUpdate?.status === 'skipped' && appUpdate.latestVersion && (
                <span className="badge">已跳过 v{appUpdate.latestVersion}</span>
              )}
              {appUpdate?.status === 'error' && (
                <span className="badge danger">检查失败</span>
              )}
            </div>
            {appUpdate && (
              <span className="app-update-checked-at">
                上次检查：{new Date(appUpdate.checkedAt).toLocaleString()}
                {appUpdate.fromCache ? '（缓存）' : ''}
              </span>
            )}
          </div>

          {localError && (
            <div className="settings-inline-notice error" role="alert">
              <AlertTriangle size={13} />
              <span>{localError}</span>
            </div>
          )}

          {appUpdate?.status === 'error' && appUpdate.errorMessage && (
            <div className="settings-inline-notice warn" role="status">
              <AlertTriangle size={13} />
              <span>{appUpdate.errorMessage}</span>
            </div>
          )}

          {(appUpdate?.status === 'update-available' || appUpdate?.status === 'skipped') &&
            appUpdate.latestVersion && (
              <div className="app-update-release-card">
                <div className="app-update-release-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong>
                      {appUpdate.releaseName ||
                        `Patchbay ${appUpdate.releaseTag ?? `v${appUpdate.latestVersion}`}`}
                    </strong>
                    {publishedDate && (
                      <span style={{ fontSize: 11, color: 'var(--text-2)' }}>
                        发布于 {publishedDate}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {!isReadOnlyRemote && appUpdate.status === 'update-available' && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={updatingSkip}
                        onClick={() => void handleSetSkippedVersion(appUpdate.latestVersion)}
                      >
                        <SkipForward size={12} />
                        跳过此版本
                      </button>
                    )}
                    {!isReadOnlyRemote && appUpdate.status === 'skipped' && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={updatingSkip}
                        onClick={() => void handleSetSkippedVersion(null)}
                      >
                        <Undo2 size={12} />
                        取消跳过
                      </button>
                    )}
                  </div>
                </div>

                <AppUpdateActionBar
                  appUpdate={appUpdate}
                  isReadOnlyRemote={isReadOnlyRemote}
                  compact
                />

                {appUpdate.releaseNotes && (
                  <pre className="app-update-release-notes">{appUpdate.releaseNotes}</pre>
                )}

                {appUpdate.assets.length > 0 && (
                  <div className="app-update-assets">
                    <span className="app-update-assets-label">
                      可用发行文件（建议对照 SHA256SUMS.txt 校验）：
                    </span>
                    <div className="app-update-asset-list">
                      {appUpdate.assets.map((asset) => (
                        <button
                          key={asset.name}
                          type="button"
                          className="ghost app-update-asset-pill"
                          title={`在浏览器中下载 ${asset.name}`}
                          onClick={() => handleOpenReleaseUrl(asset.downloadUrl)}
                        >
                          <span className="ellipsis">{asset.name}</span>
                          {asset.sizeBytes > 0 && (
                            <span className="app-update-asset-size">
                              {formatBytes(asset.sizeBytes)}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

          {skippedVersion && appUpdate?.status !== 'skipped' && !isReadOnlyRemote && (
            <div className="app-update-skipped-bar">
              <span>
                当前已忽略提醒版本：<code>v{skippedVersion}</code>
              </span>
              <button
                type="button"
                className="ghost"
                disabled={updatingSkip}
                onClick={() => void handleSetSkippedVersion(null)}
              >
                <Undo2 size={12} />
                恢复提醒
              </button>
            </div>
          )}
        </div>

        <fieldset
          className="settings-fieldset settings-fieldset-rows"
          disabled={isReadOnlyRemote}
        >
          <label className="settings-row settings-row--toggle">
            <div className="settings-row-info">
              <span className="settings-row-label">启动后自动静默检查更新</span>
              <span className="settings-row-hint">启动后及运行期间每 2 小时静默检查一次，不会弹窗打断工作</span>
            </div>
            <input
              type="checkbox"
              className="settings-toggle-input"
              checked={draft.updateAutoCheckEnabled}
              onChange={(e) => setDraftField('updateAutoCheckEnabled', e.target.checked)}
            />
          </label>

          <label className="settings-row settings-row--toggle">
            <div className="settings-row-info">
              <span className="settings-row-label">包含预发布版本</span>
              <span className="settings-row-hint">订阅 Pre-release / RC 测试通道更新提醒</span>
            </div>
            <input
              type="checkbox"
              className="settings-toggle-input"
              checked={draft.updateIncludePrerelease}
              onChange={(e) => setDraftField('updateIncludePrerelease', e.target.checked)}
            />
          </label>
        </fieldset>
      </div>
    </section>
  )
}
