import React from 'react'
import { Bell, MessageSquare, Monitor, Moon, Sun, Volume2 } from 'lucide-react'
import type { DesktopCloseBehavior } from '@shared/types'
import { playDesktopNotificationSound } from '../../utils/desktopSound'
import { ACCENT_THEME_OPTIONS } from '../../utils/settingsHelpers'
import { AppUpdateSettingsSection } from './AppUpdateSettingsSection'
import { useSettingsDraft } from './SettingsDraftContext'

export const GeneralSettingsTab: React.FC = () => {
  const { draft, setDraftField, patchDraft, isReadOnlyRemote, sectionClass } = useSettingsDraft()

  const {
    colorMode,
    accentTheme,
    uiDensity,
    chatFontSize,
    codeFontSize,
    sendOnEnter,
    defaultExpandThinking,
    defaultExpandTools,
    autoTagNewSessions,
    confirmBeforeDeleteSession,
    closeBehavior,
    trayEnabled,
    notifEnabled,
    notifOnApproval,
    notifOnCompleted,
    notifOnError,
    notifSoundEnabled,
    notifDnd
  } = draft

  return (
    <>
      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
      <div
        className={sectionClass('section-appearance')}
        data-settings-section="section-appearance"
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">外观、主题色与排版</h3>
            <p className="settings-section-desc">
              实时预览并保存深色 / 亮色外观模式、工作台强调色、信息密度与正文/代码字号（取消关闭时自动还原）。
            </p>
          </div>
        </div>

        <div className="ide-settings-box">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>外观模式</span>
            <div
              className="settings-segmented settings-segmented-3"
              role="radiogroup"
              aria-label="外观模式"
            >
              <button
                type="button"
                role="radio"
                aria-checked={colorMode === 'dark'}
                className={colorMode === 'dark' ? 'active' : undefined}
                onClick={() => setDraftField('colorMode', 'dark')}
              >
                <Moon size={13} />
                <span>深色模式</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={colorMode === 'light'}
                className={colorMode === 'light' ? 'active' : undefined}
                onClick={() => setDraftField('colorMode', 'light')}
              >
                <Sun size={13} />
                <span>亮色模式</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={colorMode === 'system'}
                className={colorMode === 'system' ? 'active' : undefined}
                onClick={() => setDraftField('colorMode', 'system')}
              >
                <Monitor size={13} />
                <span>跟随系统</span>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-1)' }}>强调主题色</span>
            <div className="settings-swatch-grid" role="radiogroup" aria-label="强调主题色">
              {ACCENT_THEME_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={accentTheme === opt.id}
                  className={`settings-swatch-card ${accentTheme === opt.id ? 'selected' : ''}`}
                  onClick={() => setDraftField('accentTheme', opt.id)}
                >
                  <span className="settings-swatch-dot" style={{ background: opt.swatch }} />
                  <span className="settings-swatch-copy">
                    <strong>{opt.label}</strong>
                    <span>{opt.description}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-two-col">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>界面信息密度</span>
              <div className="settings-segmented" role="radiogroup" aria-label="界面信息密度">
                <button
                  type="button"
                  role="radio"
                  aria-checked={uiDensity === 'comfortable'}
                  className={uiDensity === 'comfortable' ? 'active' : undefined}
                  onClick={() => setDraftField('uiDensity', 'comfortable')}
                >
                  标准舒适
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={uiDensity === 'compact'}
                  className={uiDensity === 'compact' ? 'active' : undefined}
                  onClick={() => setDraftField('uiDensity', 'compact')}
                >
                  紧凑高密度
                </button>
              </div>
            </div>

            <div className="settings-range-pair">
              <label className="settings-range-field">
                <div className="settings-range-head">
                  <span>对话与正文字号</span>
                  <code>{chatFontSize} px</code>
                </div>
                <input
                  type="range"
                  aria-label="对话与正文字号"
                  min={12}
                  max={16}
                  step={1}
                  value={chatFontSize}
                  onChange={(e) => setDraftField('chatFontSize', Number(e.target.value))}
                />
              </label>
              <label className="settings-range-field">
                <div className="settings-range-head">
                  <span>代码与 Diff 字号</span>
                  <code>{codeFontSize} px</code>
                </div>
                <input
                  type="range"
                  aria-label="代码与 Diff 字号"
                  min={11}
                  max={16}
                  step={0.5}
                  value={codeFontSize}
                  onChange={(e) => setDraftField('codeFontSize', Number(e.target.value))}
                />
              </label>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-chat-behavior')}
        data-settings-section="section-chat-behavior"
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">对话与输入交互</h3>
            <p className="settings-section-desc">
              定制输入框发送快捷键、思考过程与工具调用卡片的默认展开偏好。
            </p>
          </div>
        </div>

        <div className="ide-settings-box">
          <div className="settings-two-col">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                <MessageSquare
                  size={12}
                  style={{ verticalAlign: '-2px', marginRight: 5, color: 'var(--accent)' }}
                />
                消息发送快捷键（与输入框右下角同步）
              </span>
              <div className="settings-segmented" role="radiogroup" aria-label="消息发送快捷键">
                <button
                  type="button"
                  role="radio"
                  aria-checked={sendOnEnter}
                  className={sendOnEnter ? 'active' : undefined}
                  onClick={() => setDraftField('sendOnEnter', true)}
                >
                  Enter 发送 · Shift+Enter 换行
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={!sendOnEnter}
                  className={!sendOnEnter ? 'active' : undefined}
                  onClick={() => setDraftField('sendOnEnter', false)}
                >
                  Ctrl+Enter 发送 · Enter 换行
                </button>
              </div>
            </div>

            <div className="desktop-guard-subrow">
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={defaultExpandThinking}
                  onChange={(e) => setDraftField('defaultExpandThinking', e.target.checked)}
                />
                <span>默认展开思考过程（Thinking / Reasoning）</span>
              </label>
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={defaultExpandTools}
                  onChange={(e) => setDraftField('defaultExpandTools', e.target.checked)}
                />
                <span>默认展开工具调用明细（Tool Calls）</span>
              </label>
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={autoTagNewSessions}
                  onChange={(e) => setDraftField('autoTagNewSessions', e.target.checked)}
                />
                <span>新会话自动按首条消息打预设标签（feat / bug / refactor / review / docs / ops）</span>
              </label>
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={confirmBeforeDeleteSession}
                  onChange={(e) => setDraftField('confirmBeforeDeleteSession', e.target.checked)}
                />
                <span>删除单个会话前弹出二次确认（批量删除始终确认）</span>
              </label>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-divider" />

      <div
        className={sectionClass('section-desktop-guard')}
        data-settings-section="section-desktop-guard"
      >
        <div className="settings-section-head">
          <div>
            <h3 className="settings-section-title">关闭行为、系统托盘与桌面通知</h3>
            <p className="settings-section-desc">
              防止关闭主窗口时误杀运行中任务，并在窗口失焦或隐藏至托盘时按事件类型推送原生桌面通知。
            </p>
          </div>
        </div>

        <div className="ide-settings-box desktop-guard-box">
          <div className="settings-two-col">
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>主窗口关闭行为</span>
              <select
                aria-label="主窗口关闭行为"
                value={closeBehavior}
                onChange={(e) => {
                  const next = e.target.value as DesktopCloseBehavior
                  patchDraft(
                    next === 'tray' && !trayEnabled
                      ? { closeBehavior: next, trayEnabled: true }
                      : { closeBehavior: next }
                  )
                }}
              >
                <option value="ask">存在活跃任务时询问（推荐）</option>
                <option value="tray">直接最小化到系统托盘</option>
                <option value="quit">直接停止任务并退出</option>
              </select>
            </label>

            <div className="desktop-guard-subrow">
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={trayEnabled}
                  onChange={(e) => {
                    const checked = e.target.checked
                    patchDraft(
                      !checked && closeBehavior === 'tray'
                        ? { trayEnabled: checked, closeBehavior: 'ask' }
                        : { trayEnabled: checked }
                    )
                  }}
                />
                <span>启用系统托盘驻留（状态摘要、一键恢复与安全退出）</span>
              </label>
              <label className="desktop-guard-check-row">
                <input
                  type="checkbox"
                  checked={notifDnd}
                  onChange={(e) => setDraftField('notifDnd', e.target.checked)}
                />
                <span>免打扰模式（DND · 临时静默全部桌面通知与提示音）</span>
              </label>
            </div>
          </div>

          <div className="settings-divider" />

          <div className="desktop-guard-notif-head">
            <label className="desktop-guard-check-row">
              <input
                type="checkbox"
                checked={notifEnabled}
                onChange={(e) => setDraftField('notifEnabled', e.target.checked)}
              />
              <Bell size={13} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
                启用原生桌面通知（后台或非当前会话触发，每条审批独立提醒）
              </span>
            </label>
          </div>

          <div className="desktop-guard-checkbox-grid">
            <label className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}>
              <input
                type="checkbox"
                disabled={!notifEnabled}
                checked={notifOnApproval}
                onChange={(e) => setDraftField('notifOnApproval', e.target.checked)}
              />
              <span>等待审批请求时通知</span>
            </label>
            <label className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}>
              <input
                type="checkbox"
                disabled={!notifEnabled}
                checked={notifOnCompleted}
                onChange={(e) => setDraftField('notifOnCompleted', e.target.checked)}
              />
              <span>任务回合完成时通知</span>
            </label>
            <label className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}>
              <input
                type="checkbox"
                disabled={!notifEnabled}
                checked={notifOnError}
                onChange={(e) => setDraftField('notifOnError', e.target.checked)}
              />
              <span>任务致命报错时通知</span>
            </label>
            <div className="desktop-guard-sound-row">
              <label className={`desktop-guard-check-row ${!notifEnabled ? 'is-muted' : ''}`}>
                <input
                  type="checkbox"
                  disabled={!notifEnabled}
                  checked={notifSoundEnabled}
                  onChange={(e) => setDraftField('notifSoundEnabled', e.target.checked)}
                />
                <span>通知时播放轻量提示音</span>
              </label>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11, padding: '2px 7px' }}
                disabled={!notifEnabled}
                title="试听 Web Audio 轻量提示音"
                onClick={() => {
                  playDesktopNotificationSound('completed')
                }}
              >
                <Volume2 size={12} />
                试听
              </button>
            </div>
          </div>
        </div>
      </div>
      </fieldset>

      <div className="settings-divider" />

      <AppUpdateSettingsSection />
    </>
  )
}
