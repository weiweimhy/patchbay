import React, { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Keyboard, RotateCcw, Search, X } from 'lucide-react'
import {
  areShortcutSettingsEqual,
  captureShortcutFromEvent,
  countCustomizedShortcuts,
  DEFAULT_SHORTCUT_SETTINGS,
  detectShortcutConflicts,
  formatShortcutDisplay,
  SHORTCUT_ACTION_META,
  SHORTCUT_LAYER_GROUPS,
  type TabIndexModifier
} from '@shared/shortcuts'
import { pushModalEscape } from '../../utils/modalEscapeStack'
import { PATCHBAY_SHORTCUTS } from '../../utils/settingsHelpers'
import { useSettingsDraft } from './SettingsDraftContext'

export const ShortcutsSettingsTab: React.FC = () => {
  const {
    draft,
    settingsOpen,
    isReadOnlyRemote,
    recordingShortcutId,
    setRecordingShortcutId,
    updateShortcuts,
    resetRevision,
    sectionClass
  } = useSettingsDraft()

  const { shortcuts } = draft
  const [shortcutFilter, setShortcutFilter] = useState('')
  const [recordingHint, setRecordingHint] = useState<string | null>(null)
  const [shortcutCheatsheetExpanded, setShortcutCheatsheetExpanded] = useState(false)

  useEffect(() => {
    setRecordingHint(null)
  }, [resetRevision])

  // Clear recording state when unmounting tab
  useEffect(() => {
    return () => {
      setRecordingShortcutId(null)
    }
  }, [setRecordingShortcutId])

  // Capture-phase key recorder when editing a customizable shortcut (Esc cancels without closing SettingsModal)
  useEffect(() => {
    if (!recordingShortcutId || !settingsOpen || isReadOnlyRemote) return
    const popEscape = pushModalEscape(() => {
      setRecordingShortcutId(null)
      setRecordingHint(null)
    })
    const onRecordKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setRecordingShortcutId(null)
        setRecordingHint(null)
        return
      }
      const res = captureShortcutFromEvent({
        key: e.key,
        code: e.code,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey
      })
      if (!res.ok) {
        if (res.reason === 'needs-modifier') {
          e.preventDefault()
          e.stopPropagation()
          setRecordingHint('请搭配 Ctrl / Alt / Meta 修饰键，或使用 F1–F12 功能键（按 Esc 取消）')
        }
        return
      }
      e.preventDefault()
      e.stopPropagation()
      updateShortcuts((prev) => ({ ...prev, [recordingShortcutId]: res.binding }))
      setRecordingShortcutId(null)
      setRecordingHint(null)
    }
    window.addEventListener('keydown', onRecordKeyDown, true)
    return () => {
      popEscape()
      window.removeEventListener('keydown', onRecordKeyDown, true)
    }
  }, [recordingShortcutId, settingsOpen, isReadOnlyRemote, setRecordingShortcutId, updateShortcuts])

  const shortcutConflicts = useMemo(() => detectShortcutConflicts(shortcuts), [shortcuts])
  const shortcutConflictCount = useMemo(
    () => Object.values(shortcutConflicts).filter(Boolean).length,
    [shortcutConflicts]
  )
  const customizedShortcutCount = useMemo(() => countCustomizedShortcuts(shortcuts), [shortcuts])
  const shortcutsModifiedFromDefault = useMemo(
    () => !areShortcutSettingsEqual(shortcuts, DEFAULT_SHORTCUT_SETTINGS),
    [shortcuts]
  )
  const totalCheatsheetShortcuts = useMemo(
    () => PATCHBAY_SHORTCUTS.reduce((sum, g) => sum + g.items.length, 0),
    []
  )

  return (
    <div className={sectionClass('section-shortcuts')} data-settings-section="section-shortcuts">
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">
            <Keyboard
              size={14}
              style={{ verticalAlign: '-2px', marginRight: 6, color: 'var(--accent)' }}
            />
            全局五层快捷键配置
          </h3>
          <p className="settings-section-desc">
            按「全局布局 → 右栏一级面板 → 通用子标签 → Diff 审阅 → 集成终端」逐层隔离，默认对齐 VS Code / 浏览器 / Windows Terminal 认知。点击键位即可录制（Esc 取消）。
          </p>
        </div>
        {!isReadOnlyRemote && (
          <button
            type="button"
            className="ghost"
            disabled={!shortcutsModifiedFromDefault}
            title="将全部可配置快捷键恢复为默认值"
            onClick={() => {
              updateShortcuts(() => ({ ...DEFAULT_SHORTCUT_SETTINGS }))
              setRecordingShortcutId(null)
              setRecordingHint(null)
            }}
          >
            <RotateCcw size={12} />
            恢复全部默认
            {customizedShortcutCount > 0 ? ` (${customizedShortcutCount})` : ''}
          </button>
        )}
      </div>

      <div className="settings-shortcut-toolbar">
        <div className="settings-shortcut-filter-wrap">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            className="settings-shortcut-filter-input"
            placeholder="筛选快捷键（按功能或按键，如 Ctrl+Tab / 右侧栏 / 终端 / F7）..."
            aria-label="筛选快捷键"
            value={shortcutFilter}
            onChange={(e) => setShortcutFilter(e.target.value)}
          />
          {shortcutFilter && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="清空快捷键筛选"
              onClick={() => setShortcutFilter('')}
            >
              <X size={11} />
            </button>
          )}
        </div>
        {shortcutConflictCount > 0 && (
          <span className="settings-shortcut-conflict-pill" role="alert">
            <AlertTriangle size={12} />
            检测到 {shortcutConflictCount} 处键位冲突
          </span>
        )}
      </div>

      {recordingHint && (
        <div className="settings-shortcut-hint" role="status">
          <AlertTriangle size={13} />
          <span>{recordingHint}</span>
        </div>
      )}

      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
        <div className="settings-shortcut-layers">
          {SHORTCUT_LAYER_GROUPS.map((layer) => {
            const q = shortcutFilter.trim().toLowerCase()
            const groupItems = SHORTCUT_ACTION_META.filter((m) => {
              if (m.group !== layer.id) return false
              if (!q) return true
              const displayKey = formatShortcutDisplay(shortcuts[m.id]).toLowerCase()
              const rawKey = shortcuts[m.id].toLowerCase()
              return (
                m.label.toLowerCase().includes(q) ||
                m.description.toLowerCase().includes(q) ||
                displayKey.includes(q) ||
                rawKey.includes(q) ||
                layer.title.toLowerCase().includes(q)
              )
            })
            const showTabIndexRow =
              layer.id === 'tabs' &&
              (!q ||
                '数字键 1~9 直达子标签 ctrl+alt+1~9 ctrl+1~9'.includes(q) ||
                layer.title.toLowerCase().includes(q))
            if (groupItems.length === 0 && !showTabIndexRow) return null

            return (
              <div key={layer.id} className="settings-shortcut-card settings-shortcut-layer-card">
                <div className="settings-shortcut-layer-head">
                  <span className="settings-shortcut-layer-badge">{layer.layerLabel}</span>
                  <div className="settings-shortcut-layer-titles">
                    <div className="settings-shortcut-group-title">{layer.title}</div>
                    <div className="settings-shortcut-layer-subtitle">{layer.subtitle}</div>
                  </div>
                </div>
                <div className="settings-shortcut-list">
                  {groupItems.map((meta) => {
                    const value = shortcuts[meta.id]
                    const isRecording = recordingShortcutId === meta.id
                    const conflict = shortcutConflicts[meta.id]
                    const isDefault = value === meta.defaultBinding
                    return (
                      <div key={meta.id} className="settings-shortcut-edit-row">
                        <div className="settings-shortcut-edit-info">
                          <span className="settings-shortcut-edit-label">{meta.label}</span>
                          <span className="settings-shortcut-edit-desc">{meta.description}</span>
                          {conflict && (
                            <span className="settings-shortcut-conflict" role="alert">
                              <AlertTriangle size={11} />
                              {conflict.message}
                            </span>
                          )}
                        </div>
                        <div className="settings-shortcut-edit-controls">
                          <button
                            type="button"
                            className={`settings-shortcut-recorder ${isRecording ? 'is-recording' : ''} ${!value ? 'is-unbound' : ''} ${conflict ? 'has-conflict' : ''}`}
                            aria-pressed={isRecording}
                            aria-label={`配置「${meta.label}」快捷键，当前 ${formatShortcutDisplay(value)}`}
                            title={
                              isRecording
                                ? '请直接按下目标组合键（Esc 取消）'
                                : '点击录制新快捷键'
                            }
                            onClick={() => {
                              setRecordingHint(null)
                              setRecordingShortcutId(isRecording ? null : meta.id)
                            }}
                          >
                            {isRecording ? '按下组合键...' : formatShortcutDisplay(value)}
                          </button>
                          {!isDefault && (
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              title={`恢复默认 (${formatShortcutDisplay(meta.defaultBinding)})`}
                              aria-label={`恢复「${meta.label}」默认快捷键`}
                              onClick={() => {
                                updateShortcuts((prev) => ({
                                  ...prev,
                                  [meta.id]: meta.defaultBinding
                                }))
                                if (isRecording) {
                                  setRecordingShortcutId(null)
                                  setRecordingHint(null)
                                }
                              }}
                            >
                              <RotateCcw size={11} />
                            </button>
                          )}
                          {value && (
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              title="清除并禁用此快捷键"
                              aria-label={`清除「${meta.label}」快捷键`}
                              onClick={() => {
                                updateShortcuts((prev) => ({ ...prev, [meta.id]: '' }))
                                if (isRecording) {
                                  setRecordingShortcutId(null)
                                  setRecordingHint(null)
                                }
                              }}
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}

                  {showTabIndexRow && (
                    <div className="settings-shortcut-edit-row settings-shortcut-modifier-row">
                      <div className="settings-shortcut-edit-info">
                        <span className="settings-shortcut-edit-label">数字键 1~9 直达子标签</span>
                        <span className="settings-shortcut-edit-desc">
                          1~8 跳至对应子标签，9 跳至末项（默认 Ctrl+Alt+1~9，与一级面板 Alt+1~4 零冲突）
                        </span>
                      </div>
                      <div
                        className="settings-segmented settings-segmented-compact"
                        role="radiogroup"
                        aria-label="数字键直达子标签修饰键"
                      >
                        {(
                          [
                            { id: 'ctrl+alt', label: 'Ctrl+Alt+1~9' },
                            { id: 'ctrl', label: 'Ctrl+1~9' },
                            { id: 'off', label: '关闭' }
                          ] as Array<{ id: TabIndexModifier; label: string }>
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={shortcuts.tabIndexModifier === opt.id}
                            className={`settings-segmented-btn ${shortcuts.tabIndexModifier === opt.id ? 'active' : ''}`}
                            onClick={() =>
                              updateShortcuts((prev) => ({
                                ...prev,
                                tabIndexModifier: opt.id
                              }))
                            }
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </fieldset>

      <div className="settings-divider" />

      <div className="settings-collapsible-box">
        <button
          type="button"
          className="ghost settings-collapsible-toggle"
          aria-expanded={shortcutCheatsheetExpanded}
          onClick={() => setShortcutCheatsheetExpanded((v) => !v)}
        >
          {shortcutCheatsheetExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>默认只读快捷键速查表</span>
          <span className="badge">{totalCheatsheetShortcuts} 项</span>
        </button>
        {shortcutCheatsheetExpanded && (
          <div className="settings-shortcuts-grid">
            {PATCHBAY_SHORTCUTS.map((group) => (
              <div key={group.group} className="settings-shortcut-card">
                <div className="settings-shortcut-group-title">{group.group}</div>
                <div className="settings-shortcut-list">
                  {group.items.map((item) => (
                    <div key={item.keys} className="settings-shortcut-row">
                      <span className="settings-shortcut-desc">{item.desc}</span>
                      <kbd className="settings-kbd">{item.keys}</kbd>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
