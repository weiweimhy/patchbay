import React, { useMemo } from 'react'
import { Code2, Gauge, Plus, Trash2 } from 'lucide-react'
import {
  MAX_AUTO_COMPACT_RATIO_PCT,
  MAX_AUTO_COMPACT_TOKENS,
  MIN_AUTO_COMPACT_RATIO_PCT,
  MIN_AUTO_COMPACT_TOKENS,
  formatAutoCompactRulePreview,
  type ContextOverrideRow
} from '../../utils/settingsHelpers'
import { formatTokenCompact } from '../../utils/usageReportHelpers'
import { useSettingsDraft } from './SettingsDraftContext'

export const ContextSettingsTab: React.FC = () => {
  const {
    draft,
    setDraftField,
    isReadOnlyRemote,
    sectionClass,
    overrideMode,
    overrideRows,
    visualRowsValidation,
    jsonTextValidation,
    maxTokensCheck,
    contextRatioCheck,
    handleToggleOverrideMode,
    handleUpdateOverrideRow,
    handleRemoveOverrideRow,
    handleAddOverrideRow
  } = useSettingsDraft()

  const { compactEnabled, maxTokens, contextRatio, overridesText } = draft

  const rulePreview = useMemo(
    () =>
      formatAutoCompactRulePreview(
        compactEnabled,
        maxTokensCheck.valid ? maxTokensCheck.value : null,
        contextRatioCheck.valid ? contextRatioCheck.pct : null
      ),
    [compactEnabled, maxTokensCheck, contextRatioCheck]
  )

  return (
    <div
      className={sectionClass('section-context-compact')}
      data-settings-section="section-context-compact"
    >
      <div className="settings-section-head">
        <div>
          <h3 className="settings-section-title">全局上下文压缩策略</h3>
          <p className="settings-section-desc">
            配置双阈值自动压缩（仅在 Turn 结束安全边界触发）；每个会话的实时上下文占比与一键压缩可在输入框直接查看与操作。
          </p>
        </div>
      </div>

      <fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>
        <div className="settings-card">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={compactEnabled}
              onChange={(e) => setDraftField('compactEnabled', e.target.checked)}
            />
            <span style={{ color: 'var(--text-0)', fontWeight: 550 }}>
              启用自动上下文压缩（自动落盘 <code>checkpoints/ckpt-NNN.md</code> 并释放上下文窗口）
            </span>
          </label>

          <div className={`settings-rule-preview ${rulePreview.tone}`}>
            <Gauge size={14} style={{ flexShrink: 0 }} />
            <span>{rulePreview.text}</span>
          </div>

          <div className="settings-two-col">
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span className="settings-field-label-row">
                <span>
                  绝对 Token 上限（{formatTokenCompact(MIN_AUTO_COMPACT_TOKENS)}–
                  {formatTokenCompact(MAX_AUTO_COMPACT_TOKENS)}，留空禁用）
                </span>
                {maxTokensCheck.valid && maxTokensCheck.value !== null && (
                  <span className="badge settings-token-preview-badge">
                    = {formatTokenCompact(maxTokensCheck.value)}
                  </span>
                )}
              </span>
              <input
                type="number"
                min={MIN_AUTO_COMPACT_TOKENS}
                max={MAX_AUTO_COMPACT_TOKENS}
                step={1000}
                className={!maxTokensCheck.valid ? 'input-invalid' : undefined}
                value={maxTokens}
                onChange={(e) => setDraftField('maxTokens', e.target.value)}
                placeholder="512000"
                style={{ fontFamily: 'var(--mono)' }}
              />
              <div className="settings-preset-pills" role="group" aria-label="Token 上限快捷预设">
                {[
                  { label: '256k', value: '256000' },
                  { label: '512k', value: '512000' },
                  { label: '1M', value: '1000000' }
                ].map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    className={`ghost settings-preset-pill ${maxTokens.trim() === preset.value ? 'active' : ''}`}
                    onClick={() => setDraftField('maxTokens', preset.value)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              {!maxTokensCheck.valid && (
                <span className="settings-field-error">{maxTokensCheck.error}</span>
              )}
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, color: 'var(--text-1)' }}>
                窗口比例上限 %（{MIN_AUTO_COMPACT_RATIO_PCT}–{MAX_AUTO_COMPACT_RATIO_PCT}
                %，留空禁用）
              </span>
              <input
                type="number"
                min={MIN_AUTO_COMPACT_RATIO_PCT}
                max={MAX_AUTO_COMPACT_RATIO_PCT}
                step={1}
                className={!contextRatioCheck.valid ? 'input-invalid' : undefined}
                value={contextRatio}
                onChange={(e) => setDraftField('contextRatio', e.target.value)}
                placeholder="70"
                style={{ fontFamily: 'var(--mono)' }}
              />
              {!contextRatioCheck.valid && (
                <span className="settings-field-error">{contextRatioCheck.error}</span>
              )}
            </label>
          </div>

          {/* Engine / Model Overrides: Visual Row Editor + Advanced JSON Toggle */}
          <div className="settings-overrides-block">
            <div className="settings-overrides-head">
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-1)' }}>
                按引擎 / 模型覆写规则
              </span>
              <div className="settings-mode-toggle" role="group" aria-label="覆写编辑模式">
                <button
                  type="button"
                  className={`ghost ${overrideMode === 'visual' ? 'active' : ''}`}
                  onClick={() => handleToggleOverrideMode('visual')}
                >
                  可视化行编辑
                </button>
                <button
                  type="button"
                  className={`ghost ${overrideMode === 'json' ? 'active' : ''}`}
                  onClick={() => handleToggleOverrideMode('json')}
                >
                  <Code2 size={12} />
                  高级 JSON 模式
                </button>
              </div>
            </div>

            {overrideMode === 'visual' ? (
              <div className="settings-override-rows">
                {overrideRows.length === 0 ? (
                  <div className="settings-override-empty">
                    暂无引擎/模型覆写规则，全部会话均使用上方全局阈值。点击下方可按{' '}
                    <code>agy</code> / <code>codex</code> / <code>workbuddy</code> 或具体模型名单独覆写。
                  </div>
                ) : (
                  <>
                    <div className="settings-override-cols-head">
                      <span>引擎 / 模型标识</span>
                      <span>开关覆写</span>
                      <span>Token 上限</span>
                      <span>比例 %</span>
                      <span />
                    </div>
                    {overrideRows.map((row) => (
                      <div key={row.id} className="settings-override-row">
                        <input
                          list="patchbay-override-targets"
                          value={row.key}
                          onChange={(e) => handleUpdateOverrideRow(row.id, { key: e.target.value })}
                          placeholder="如 codex / agy / gpt-5"
                          style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        />
                        <select
                          value={row.enabled}
                          onChange={(e) =>
                            handleUpdateOverrideRow(row.id, {
                              enabled: e.target.value as ContextOverrideRow['enabled']
                            })
                          }
                        >
                          <option value="inherit">继承全局</option>
                          <option value="true">强制启用</option>
                          <option value="false">强制禁用</option>
                        </select>
                        <input
                          type="number"
                          min={MIN_AUTO_COMPACT_TOKENS}
                          max={MAX_AUTO_COMPACT_TOKENS}
                          step={1000}
                          value={row.maxTokens}
                          onChange={(e) =>
                            handleUpdateOverrideRow(row.id, { maxTokens: e.target.value })
                          }
                          placeholder="继承"
                          style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        />
                        <input
                          type="number"
                          min={MIN_AUTO_COMPACT_RATIO_PCT}
                          max={MAX_AUTO_COMPACT_RATIO_PCT}
                          step={1}
                          value={row.contextRatioPct}
                          onChange={(e) =>
                            handleUpdateOverrideRow(row.id, {
                              contextRatioPct: e.target.value
                            })
                          }
                          placeholder="继承"
                          style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                        />
                        <button
                          type="button"
                          className="ghost danger-icon-btn"
                          title="删除此覆写规则"
                          aria-label="删除覆写规则"
                          onClick={() => handleRemoveOverrideRow(row.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </>
                )}
                <datalist id="patchbay-override-targets">
                  <option value="agy" />
                  <option value="codex" />
                  <option value="workbuddy" />
                </datalist>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button type="button" onClick={handleAddOverrideRow}>
                    <Plus size={12} />
                    添加覆写规则
                  </button>
                </div>
                {!visualRowsValidation.ok && (
                  <div className="settings-field-error">{visualRowsValidation.error}</div>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                  示例：<code>{`{"codex": {"contextRatio": 0.75, "maxTokens": 400000}}`}</code>
                </span>
                <textarea
                  rows={5}
                  className={!jsonTextValidation.ok ? 'input-invalid' : undefined}
                  style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
                  value={overridesText}
                  onChange={(e) => setDraftField('overridesText', e.target.value)}
                />
                {!jsonTextValidation.ok && (
                  <span className="settings-field-error">{jsonTextValidation.error}</span>
                )}
              </div>
            )}
          </div>
        </div>
      </fieldset>
    </div>
  )
}
