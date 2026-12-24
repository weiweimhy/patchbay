import React from 'react'
import { AlertTriangle, Check, RotateCcw } from 'lucide-react'
import { useSettingsDraft } from './SettingsDraftContext'

export const SettingsFooter: React.FC = () => {
  const {
    settingsTab,
    caps,
    isReadOnlyRemote,
    isDirty,
    promptEditorDirty,
    saving,
    saveMessage,
    error,
    handleResetChanges,
    handleResetCurrentTabDefaults,
    handleRequestClose,
    handleSave
  } = useSettingsDraft()

  const showSaveFooter =
    settingsTab !== 'remote' &&
    (settingsTab === 'general' ||
      settingsTab === 'shortcuts' ||
      settingsTab === 'prompts' ||
      settingsTab === 'agent' ||
      settingsTab === 'workbench' ||
      settingsTab === 'context' ||
      settingsTab === 'cache' ||
      isDirty ||
      promptEditorDirty)

  if (!showSaveFooter) return null

  const canResetCurrentTabDefaults =
    !isReadOnlyRemote &&
    (settingsTab === 'general' ||
      settingsTab === 'shortcuts' ||
      settingsTab === 'agent' ||
      settingsTab === 'workbench' ||
      settingsTab === 'context' ||
      settingsTab === 'cache')

  return (
    <div className="settings-footer">
      <div className="settings-footer-status">
        {error ? (
          <span className="settings-footer-error">
            <AlertTriangle size={13} />
            <span>{error}</span>
          </span>
        ) : saveMessage ? (
          <span className="settings-footer-saved">
            <Check size={13} />
            <span>{saveMessage}</span>
          </span>
        ) : isDirty ? (
          <span className="settings-footer-dirty">
            <span className="settings-dirty-dot" />
            <span>有未保存的更改</span>
            <button
              type="button"
              className="ghost settings-reset-btn"
              disabled={saving}
              onClick={handleResetChanges}
            >
              <RotateCcw size={12} />
              重置更改
            </button>
          </span>
        ) : null}
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {canResetCurrentTabDefaults && (
          <button
            type="button"
            className="ghost"
            disabled={saving}
            title="仅将当前分类的表单草稿恢复为出厂默认值（点击「保存设置」后生效）"
            onClick={handleResetCurrentTabDefaults}
          >
            <RotateCcw size={12} />
            恢复本页默认
          </button>
        )}
        <button type="button" disabled={saving} onClick={() => void handleRequestClose()}>
          {isReadOnlyRemote ? '关闭' : '取消'}
        </button>
        <button
          type="button"
          className="primary"
          disabled={isReadOnlyRemote || saving}
          title={isReadOnlyRemote ? caps.hostSettingsReason ?? undefined : undefined}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中...' : '保存设置'}
        </button>
      </div>
    </div>
  )
}
