import React from 'react'
import { Bell, BellOff, Check, MessageSquare, Monitor, Moon, Sun, Volume2 } from 'lucide-react'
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
    launchAtLogin,
    startHiddenToTray,
    notifEnabled,
    notifOnApproval,
    notifOnCompleted,
    notifOnError,
    notifSoundEnabled,
    notifDnd
  } = draft

  return (
    <div className="general-settings-stack">
      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
        {/* 1. 外观、主题色与排版 */}
        <section
          className={sectionClass('section-appearance')}
          data-settings-section="section-appearance"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">外观、主题色与排版</h3>
              <p className="settings-section-desc">
                实时预览外观模式、强调色、信息密度与字号，取消关闭时自动还原。
              </p>
            </div>
          </div>

          <div className="settings-group-card">
            <div className="settings-row">
              <div className="settings-row-info">
                <span className="settings-row-label">外观模式</span>
                <span className="settings-row-hint">切换深色、亮色或自动跟随系统主题</span>
              </div>
              <div className="settings-row-control">
                <div
                  className="settings-segmented settings-segmented-3 settings-segmented-inline"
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
                    <span>深色</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={colorMode === 'light'}
                    className={colorMode === 'light' ? 'active' : undefined}
                    onClick={() => setDraftField('colorMode', 'light')}
                  >
                    <Sun size={13} />
                    <span>亮色</span>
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
            </div>

            <div className="settings-row settings-row--stack">
              <div className="settings-row-info">
                <span className="settings-row-label">强调主题色</span>
                <span className="settings-row-hint">应用于主按钮、活动标签、焦点高亮与选中态</span>
              </div>
              <div className="settings-swatch-grid" role="radiogroup" aria-label="强调主题色">
                {ACCENT_THEME_OPTIONS.map((opt) => {
                  const selected = accentTheme === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`settings-swatch-card ${selected ? 'selected' : ''}`}
                      onClick={() => setDraftField('accentTheme', opt.id)}
                    >
                      <span className="settings-swatch-dot" style={{ background: opt.swatch }} />
                      <span className="settings-swatch-copy">
                        <strong>{opt.label}</strong>
                        <span>{opt.description}</span>
                      </span>
                      {selected && (
                        <span className="settings-swatch-check" aria-hidden="true">
                          <Check size={11} strokeWidth={2.5} />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="settings-row">
              <div className="settings-row-info">
                <span className="settings-row-label">界面信息密度</span>
                <span className="settings-row-hint">紧凑模式可收窄侧栏与消息行距，同屏展示更多内容</span>
              </div>
              <div className="settings-row-control">
                <div
                  className="settings-segmented settings-segmented-inline"
                  role="radiogroup"
                  aria-label="界面信息密度"
                >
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
            </div>

            <div className="settings-row settings-row--stack">
              <div className="settings-row-info">
                <span className="settings-row-label">字号排版</span>
                <span className="settings-row-hint">分别调整对话正文与代码 / Diff 审阅区域的字体大小</span>
              </div>
              <div className="settings-font-grid">
                <label className="settings-range-card">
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
                  <div className="settings-range-scale" aria-hidden="true">
                    <span>12 px</span>
                    <span>默认 14 px</span>
                    <span>16 px</span>
                  </div>
                </label>

                <label className="settings-range-card">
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
                  <div className="settings-range-scale" aria-hidden="true">
                    <span>11 px</span>
                    <span>默认 12.5 px</span>
                    <span>16 px</span>
                  </div>
                </label>
              </div>
            </div>
          </div>
        </section>

        {/* 2. 对话与输入交互 */}
        <section
          className={sectionClass('section-chat-behavior')}
          data-settings-section="section-chat-behavior"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">对话与输入交互</h3>
              <p className="settings-section-desc">
                定制输入框发送快捷键、消息卡片展开偏好与会话管理默认行为。
              </p>
            </div>
          </div>

          <div className="settings-group-card">
            <div className="settings-row settings-row--wrap">
              <div className="settings-row-info">
                <span className="settings-row-label">
                  <MessageSquare size={13} className="settings-row-icon" />
                  消息发送快捷键
                </span>
                <span className="settings-row-hint">与对话输入框右下角的发送方式开关双向同步</span>
              </div>
              <div className="settings-row-control">
                <div
                  className="settings-segmented settings-segmented-inline settings-segmented-hotkey"
                  role="radiogroup"
                  aria-label="消息发送快捷键"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={sendOnEnter}
                    className={sendOnEnter ? 'active' : undefined}
                    onClick={() => setDraftField('sendOnEnter', true)}
                  >
                    <span className="settings-seg-title">Enter 发送</span>
                    <span className="settings-seg-sub">Shift+Enter 换行</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!sendOnEnter}
                    className={!sendOnEnter ? 'active' : undefined}
                    onClick={() => setDraftField('sendOnEnter', false)}
                  >
                    <span className="settings-seg-title">Ctrl+Enter 发送</span>
                    <span className="settings-seg-sub">Enter 换行</span>
                  </button>
                </div>
              </div>
            </div>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">默认展开思考过程</span>
                <span className="settings-row-hint">
                  自动展开模型的 Thinking / Reasoning 推理折叠块
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={defaultExpandThinking}
                onChange={(e) => setDraftField('defaultExpandThinking', e.target.checked)}
              />
            </label>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">默认展开工具调用明细</span>
                <span className="settings-row-hint">
                  自动展开 Tool Calls 的入参、执行命令与输出摘要
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={defaultExpandTools}
                onChange={(e) => setDraftField('defaultExpandTools', e.target.checked)}
              />
            </label>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">新会话自动打预设标签</span>
                <span className="settings-row-hint">
                  依据首条消息自动归类为 feat / bug / refactor / review / docs / ops
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={autoTagNewSessions}
                onChange={(e) => setDraftField('autoTagNewSessions', e.target.checked)}
              />
            </label>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">删除单个会话前弹出二次确认</span>
                <span className="settings-row-hint">
                  防止误操作删除历史对话（批量删除始终强制二次确认）
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={confirmBeforeDeleteSession}
                onChange={(e) => setDraftField('confirmBeforeDeleteSession', e.target.checked)}
              />
            </label>
          </div>
        </section>

        {/* 3. 关闭行为、系统托盘与桌面通知 */}
        <section
          className={sectionClass('section-desktop-guard')}
          data-settings-section="section-desktop-guard"
        >
          <div className="settings-section-head">
            <div>
              <h3 className="settings-section-title">关闭行为、系统托盘与桌面通知</h3>
              <p className="settings-section-desc">
                防止关闭主窗口时误杀运行中任务，并在后台或托盘状态下按事件类型推送原生桌面提醒。
              </p>
            </div>
          </div>

          <div className="settings-group-card">
            <div className="settings-row">
              <div className="settings-row-info">
                <span className="settings-row-label">主窗口关闭行为</span>
                <span className="settings-row-hint">点击右上角关闭按钮时的默认处理策略</span>
              </div>
              <div className="settings-row-control">
                <select
                  className="settings-select-compact"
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
              </div>
            </div>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">启用系统托盘驻留</span>
                <span className="settings-row-hint">
                  常驻托盘图标，支持查看运行摘要、远程网关状态、一键恢复主窗口与安全退出
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={trayEnabled}
                onChange={(e) => {
                  const checked = e.target.checked
                  patchDraft(
                    !checked
                      ? {
                          trayEnabled: false,
                          startHiddenToTray: false,
                          ...(closeBehavior === 'tray' ? { closeBehavior: 'ask' } : {})
                        }
                      : { trayEnabled: true }
                  )
                }}
              />
            </label>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">随系统登录自动启动 Patchbay</span>
                <span className="settings-row-hint">
                  仅对已打包版本在解锁登录桌面会话后生效（非未登录锁屏态系统服务）；便携版移动目录后需重新开关一次。
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={launchAtLogin}
                onChange={(e) => {
                  const checked = e.target.checked
                  patchDraft(
                    checked
                      ? { launchAtLogin: true }
                      : { launchAtLogin: false, startHiddenToTray: false }
                  )
                }}
              />
            </label>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">登录自启时静默最小化到托盘</span>
                <span className="settings-row-hint">
                  以 <code>--start-hidden</code> 启动不弹出主窗口，适合远程主力机常驻网关（需启用系统托盘；若托盘异常会自动回退显窗）。
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                disabled={!launchAtLogin || !trayEnabled}
                checked={launchAtLogin && trayEnabled && startHiddenToTray}
                onChange={(e) => setDraftField('startHiddenToTray', e.target.checked)}
              />
            </label>

            <div className="settings-row settings-row--stack settings-notif-block">
              <label className="settings-notif-master">
                <div className="settings-row-info">
                  <span className="settings-row-label">
                    <Bell size={13} className="settings-row-icon" />
                    启用原生桌面通知
                  </span>
                  <span className="settings-row-hint">
                    窗口失焦或非当前会话时触发系统提醒，每条待审批请求独立推送
                  </span>
                </div>
                <input
                  type="checkbox"
                  className="settings-toggle-input"
                  checked={notifEnabled}
                  onChange={(e) => setDraftField('notifEnabled', e.target.checked)}
                />
              </label>

              <div className={`settings-notif-subpanel ${!notifEnabled ? 'is-muted' : ''}`}>
                <div className="settings-notif-grid">
                  <label className={`settings-notif-item ${!notifEnabled ? 'is-muted' : ''}`}>
                    <input
                      type="checkbox"
                      disabled={!notifEnabled}
                      checked={notifOnApproval}
                      onChange={(e) => setDraftField('notifOnApproval', e.target.checked)}
                    />
                    <span>等待审批请求时通知</span>
                  </label>

                  <label className={`settings-notif-item ${!notifEnabled ? 'is-muted' : ''}`}>
                    <input
                      type="checkbox"
                      disabled={!notifEnabled}
                      checked={notifOnCompleted}
                      onChange={(e) => setDraftField('notifOnCompleted', e.target.checked)}
                    />
                    <span>任务回合完成时通知</span>
                  </label>

                  <label className={`settings-notif-item ${!notifEnabled ? 'is-muted' : ''}`}>
                    <input
                      type="checkbox"
                      disabled={!notifEnabled}
                      checked={notifOnError}
                      onChange={(e) => setDraftField('notifOnError', e.target.checked)}
                    />
                    <span>任务致命报错时通知</span>
                  </label>

                  <div className="settings-notif-sound-item">
                    <label className={`settings-notif-item ${!notifEnabled ? 'is-muted' : ''}`}>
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
                      className="ghost settings-sound-preview-btn"
                      disabled={!notifEnabled}
                      title="试听 Web Audio 轻量提示音"
                      onClick={() => {
                        playDesktopNotificationSound('completed')
                      }}
                    >
                      <Volume2 size={12} />
                      <span>试听</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <label className="settings-row settings-row--toggle">
              <div className="settings-row-info">
                <span className="settings-row-label">
                  <BellOff size={13} className="settings-row-icon" />
                  免打扰模式（DND）
                </span>
                <span className="settings-row-hint">
                  临时静默全部桌面通知与提示音（也可在底部状态栏快速切换）
                </span>
              </div>
              <input
                type="checkbox"
                className="settings-toggle-input"
                checked={notifDnd}
                onChange={(e) => setDraftField('notifDnd', e.target.checked)}
              />
            </label>
          </div>
        </section>
      </fieldset>

      <AppUpdateSettingsSection />
    </div>
  )
}
