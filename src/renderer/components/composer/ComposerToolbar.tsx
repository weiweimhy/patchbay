import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArrowLeftRight,
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownRight,
  FileText,
  Flame,
  Hand,
  ListPlus,
  Loader2,
  Lock,
  MessagesSquare,
  Minimize2,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Square,
  X,
  Zap
} from 'lucide-react'
import type {
  EngineId,
  ModelOption,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import type {
  ComposerCatalogResult,
  ComposerCommandEntry,
  PinnedSkillBinding,
  Session
} from '@shared/types'
import {
  buildPinnedSkillBinding,
  formatPinnedSkillCommand
} from '../../utils/collaborationModes'
import {
  COMPOSER_MODES,
  detectModelBrand,
  formatReasoningSummaryLabel,
  formatServiceTierLabel,
  getComposerModeMeta,
  isHighCostServiceTier,
  resolveModelDisplay,
  resolveModelServiceTiers
} from '../../utils/composerPickerHelpers'
import {
  MAX_STASH_ITEMS_PER_SESSION,
  type PromptStashItem
} from '../../utils/promptStashStore'
import { pushModalEscape } from '../../utils/modalEscapeStack'
import { formatTokenCompact } from '../../utils/usageReportHelpers'
import { ComposerPlusMenu } from '../ComposerPlusMenu'
import { ModelBrandIcon, ModelPickerPopover } from '../ModelPickerPopover'
import type { ComposerContextViewModel } from './ComposerTokenSpeedCap'
import type { RunningSendMode } from './useComposerDraft'

export type ComposerPopoverKind =
  | 'plus'
  | 'templates'
  | 'engine'
  | 'model'
  | 'skills'
  | 'mode'
  | 'context'
  | 'speed'
  | 'send'
  | null

export function useComposerPopovers(params: {
  shellRef: React.RefObject<HTMLDivElement | null>
  sessionEngine: EngineId
  sessionMode: UnifiedMode
  hasActiveToken: boolean
  clearActiveToken: () => void
  canSwitchEngineDirectly: boolean
  canUseAutoMode: boolean
  canUseTurboMode: boolean
  onEnsureModelsLoaded?: () => void
  onModelChange: (model: string | null) => void | Promise<void>
  onModeChange: (mode: UnifiedMode) => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onSwitchEmptyEngine?: (engine: EngineId) => void | Promise<void>
  focusTextarea: () => void
}) {
  const {
    shellRef,
    sessionEngine,
    sessionMode,
    hasActiveToken,
    clearActiveToken,
    canSwitchEngineDirectly,
    canUseAutoMode,
    canUseTurboMode,
    onEnsureModelsLoaded,
    onModelChange,
    onModeChange,
    onOpenSwitchEngine,
    onSwitchEmptyEngine,
    focusTextarea
  } = params

  const [openPopover, setOpenPopover] = useState<ComposerPopoverKind>(null)
  const [modeHighlightIdx, setModeHighlightIdx] = useState(0)
  const prevNonPlanModeRef = useRef<UnifiedMode>(
    sessionMode === 'read-only' ? 'approve-edits' : sessionMode
  )
  const clearActiveTokenRef = useRef(clearActiveToken)
  clearActiveTokenRef.current = clearActiveToken

  const contextPopoverOpen = openPopover === 'context'
  const speedPopoverOpen = openPopover === 'speed'
  const modelPopoverOpen = openPopover === 'model'
  const skillPopoverOpen = openPopover === 'skills'
  const modePopoverOpen = openPopover === 'mode'

  useEffect(() => {
    if (sessionMode !== 'read-only') {
      prevNonPlanModeRef.current = sessionMode
    }
  }, [sessionMode])

  // Close toolbar popovers when @ or / autocomplete activates
  useEffect(() => {
    if (hasActiveToken && openPopover) {
      setOpenPopover(null)
    }
  }, [hasActiveToken, openPopover])

  // Ensure engine models are loaded when user opens the model picker
  useEffect(() => {
    if (!modelPopoverOpen) return
    onEnsureModelsLoaded?.()
  }, [modelPopoverOpen, onEnsureModelsLoaded])

  // Register open toolbar popover on shared LIFO modalEscapeStack
  useEffect(() => {
    if (!openPopover) return
    return pushModalEscape(() => {
      setOpenPopover(null)
      focusTextarea()
    })
  }, [openPopover, focusTextarea])

  const selectModelId = useCallback(
    (modelId: string | null) => {
      void onModelChange(modelId)
      setOpenPopover(null)
      focusTextarea()
    },
    [onModelChange, focusTextarea]
  )

  const selectPermissionMode = useCallback(
    (mode: UnifiedMode) => {
      if (mode === 'auto' && !canUseAutoMode) return
      if (mode === 'turbo' && !canUseTurboMode) return
      void onModeChange(mode)
      setOpenPopover(null)
      focusTextarea()
    },
    [canUseAutoMode, canUseTurboMode, onModeChange, focusTextarea]
  )

  // Close open popover on outside click, plus keyboard nav for mode popover (Escape handled by modalEscapeStack)
  useEffect(() => {
    if (!openPopover) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && shellRef.current && shellRef.current.contains(target)) return
      if (target instanceof Element && target.closest('[data-model-picker-submenu="true"]')) return
      setOpenPopover(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const targetEl = e.target as HTMLElement | null
      if (
        targetEl &&
        (targetEl.tagName === 'TEXTAREA' ||
          targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'SELECT' ||
          targetEl.isContentEditable)
      ) {
        return
      }
      if (openPopover === 'mode') {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i + 1) % COMPOSER_MODES.length)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i - 1 + COMPOSER_MODES.length) % COMPOSER_MODES.length)
        } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          e.preventDefault()
          const target = COMPOSER_MODES[modeHighlightIdx]
          if (target) selectPermissionMode(target.id)
        }
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [shellRef, openPopover, modeHighlightIdx, selectPermissionMode])

  const closePopovers = useCallback(() => {
    setOpenPopover(null)
  }, [])

  const openModelPopover = useCallback(() => {
    setOpenPopover('model')
  }, [])

  const toggleSpeedPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'speed' ? null : 'speed'))
  }, [])

  const togglePlusPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'plus' ? null : 'plus'))
  }, [])

  const toggleTemplatesPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'templates' ? null : 'templates'))
  }, [])

  const toggleEnginePopover = useCallback(() => {
    clearActiveTokenRef.current()
    if (!canSwitchEngineDirectly) {
      setOpenPopover(null)
      onOpenSwitchEngine?.()
      return
    }
    setOpenPopover((cur) => (cur === 'engine' ? null : 'engine'))
  }, [canSwitchEngineDirectly, onOpenSwitchEngine])

  const selectDirectEngine = useCallback(
    (engine: EngineId) => {
      setOpenPopover(null)
      if (engine === sessionEngine) {
        focusTextarea()
        return
      }
      void onSwitchEmptyEngine?.(engine)
    },
    [sessionEngine, focusTextarea, onSwitchEmptyEngine]
  )

  const toggleModelPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'model' ? null : 'model'))
  }, [])

  const toggleSkillPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'skills' ? null : 'skills'))
  }, [])

  const toggleModePopover = useCallback(() => {
    clearActiveTokenRef.current()
    if (modePopoverOpen) {
      setOpenPopover(null)
      return
    }
    const idx = COMPOSER_MODES.findIndex((m) => m.id === sessionMode)
    setModeHighlightIdx(idx >= 0 ? idx : 0)
    setOpenPopover('mode')
  }, [modePopoverOpen, sessionMode])

  const toggleContextPopover = useCallback(() => {
    clearActiveTokenRef.current()
    setOpenPopover((cur) => (cur === 'context' ? null : 'context'))
  }, [])

  const handleTogglePlanModeFromMenu = useCallback(() => {
    if (sessionMode === 'read-only') {
      const candidate = prevNonPlanModeRef.current
      const fallback: UnifiedMode =
        candidate === 'turbo' && !canUseTurboMode
          ? canUseAutoMode
            ? 'auto'
            : 'approve-edits'
          : candidate === 'auto' && !canUseAutoMode
            ? 'approve-edits'
            : candidate
      selectPermissionMode(fallback)
    } else {
      prevNonPlanModeRef.current = sessionMode
      selectPermissionMode('read-only')
    }
  }, [sessionMode, canUseTurboMode, canUseAutoMode, selectPermissionMode])

  return {
    openPopover,
    setOpenPopover,
    closePopovers,
    openModelPopover,
    contextPopoverOpen,
    speedPopoverOpen,
    modelPopoverOpen,
    skillPopoverOpen,
    modePopoverOpen,
    modeHighlightIdx,
    setModeHighlightIdx,
    selectModelId,
    selectPermissionMode,
    selectDirectEngine,
    toggleSpeedPopover,
    togglePlusPopover,
    toggleTemplatesPopover,
    toggleEnginePopover,
    toggleModelPopover,
    toggleSkillPopover,
    toggleModePopover,
    toggleContextPopover,
    handleTogglePlanModeFromMenu
  }
}

export function renderModeIcon(mode: UnifiedMode, size = 13): React.ReactElement {
  switch (mode) {
    case 'read-only':
      return <Shield size={size} />
    case 'approve-edits':
      return <Hand size={size} />
    case 'auto':
      return <Zap size={size} />
    case 'turbo':
      return <Flame size={size} />
  }
}

export interface ComposerToolbarPopoversProps {
  session: Session
  projectId: string | null
  openPopover: ComposerPopoverKind
  setOpenPopover: React.Dispatch<React.SetStateAction<ComposerPopoverKind>>
  models: ModelOption[]
  modelsLoading: boolean
  onRefreshModels?: () => void
  serviceTier: string | null
  reasoningSummary: ReasoningSummaryLevel | null
  onServiceTierChange?: (serviceTier: string | null) => void | Promise<void>
  onReasoningSummaryChange?: (summary: ReasoningSummaryLevel | null) => void | Promise<void>
  canSwitchEngineDirectly: boolean
  selectDirectEngine: (engine: EngineId) => void
  selectModelId: (modelId: string | null) => void
  pinnedSkill: PinnedSkillBinding | null
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  composerCatalog: ComposerCatalogResult | null
  catalogLoading: boolean
  refreshComposerCatalog: () => void
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode: boolean
  turboModeReason: string | null
  isAutoModeDegraded: boolean
  degradedModeReason: string
  modeHighlightIdx: number
  setModeHighlightIdx: React.Dispatch<React.SetStateAction<number>>
  selectPermissionMode: (mode: UnifiedMode) => void
  vcsDirtyCount: number
  vcsFilesCount: number
  onPickImages: () => void
  onTriggerAt: () => void
  onTriggerSlash: () => void
  onTriggerSkill: () => void
  onInsertVcsChanges?: () => void
  onTogglePlanMode: () => void
  onCompactContext?: () => void | Promise<void>
  isSending: boolean
  isCompacting: boolean
  onOpenSwitchEngine?: () => void
  canExport: boolean
  onExportMarkdown: () => void
  focusTextarea: () => void
}

export const ComposerToolbarPopovers: React.FC<ComposerToolbarPopoversProps> = ({
  session,
  projectId,
  openPopover,
  setOpenPopover,
  models,
  modelsLoading,
  onRefreshModels,
  serviceTier,
  reasoningSummary,
  onServiceTierChange,
  onReasoningSummaryChange,
  canSwitchEngineDirectly,
  selectDirectEngine,
  selectModelId,
  pinnedSkill,
  onPinnedSkillChange,
  composerCatalog,
  catalogLoading,
  refreshComposerCatalog,
  canUseAutoMode,
  autoModeReason,
  canUseTurboMode,
  turboModeReason,
  isAutoModeDegraded,
  degradedModeReason,
  modeHighlightIdx,
  setModeHighlightIdx,
  selectPermissionMode,
  vcsDirtyCount,
  vcsFilesCount,
  onPickImages,
  onTriggerAt,
  onTriggerSlash,
  onTriggerSkill,
  onInsertVcsChanges,
  onTogglePlanMode,
  onCompactContext,
  isSending,
  isCompacting,
  onOpenSwitchEngine,
  canExport,
  onExportMarkdown,
  focusTextarea
}) => {
  const [skillQuery, setSkillQuery] = useState('')
  const skillSearchRef = useRef<HTMLInputElement>(null)

  const enginePopoverOpen = openPopover === 'engine'
  const modelPopoverOpen = openPopover === 'model'
  const skillPopoverOpen = openPopover === 'skills'
  const modePopoverOpen = openPopover === 'mode'
  const plusPopoverOpen = openPopover === 'plus'

  useEffect(() => {
    if (!skillPopoverOpen) return
    setSkillQuery('')
    const raf = window.requestAnimationFrame(() => skillSearchRef.current?.focus())
    return () => window.cancelAnimationFrame(raf)
  }, [skillPopoverOpen])

  const filteredCatalogSkills = useMemo(() => {
    const allSkills = composerCatalog?.skills ?? []
    const needle = skillQuery.trim().toLowerCase()
    const matched = needle
      ? allSkills.filter((skill) => {
          const cmd = formatPinnedSkillCommand(session.engine, skill.name).toLowerCase()
          return (
            skill.name.toLowerCase().includes(needle) ||
            (skill.label ?? '').toLowerCase().includes(needle) ||
            (skill.description ?? '').toLowerCase().includes(needle) ||
            cmd.includes(needle)
          )
        })
      : allSkills
    if (!pinnedSkill) return matched
    const pinnedNameLower = pinnedSkill.name.toLowerCase()
    return [...matched].sort((a, b) => {
      const aPinned = a.name.toLowerCase() === pinnedNameLower ? 0 : 1
      const bPinned = b.name.toLowerCase() === pinnedNameLower ? 0 : 1
      return aPinned - bPinned
    })
  }, [composerCatalog?.skills, skillQuery, session.engine, pinnedSkill])

  const handleTogglePinSkillFromCatalog = useCallback(
    (skill: ComposerCommandEntry) => {
      if (!onPinnedSkillChange) return
      const isAlreadyPinned = Boolean(
        pinnedSkill && pinnedSkill.name.toLowerCase() === skill.name.toLowerCase()
      )
      if (isAlreadyPinned) {
        void onPinnedSkillChange(null)
      } else {
        const binding = buildPinnedSkillBinding({
          name: skill.name,
          label: skill.label,
          description: skill.description,
          source:
            skill.source === 'project' || skill.source === 'user' || skill.source === 'builtin'
              ? skill.source
              : undefined
        })
        if (binding) {
          void onPinnedSkillChange(binding)
        }
      }
      setOpenPopover(null)
      focusTextarea()
    },
    [onPinnedSkillChange, pinnedSkill, setOpenPopover, focusTextarea]
  )

  return (
    <>
      {/* Direct Engine Picker Popover (available before first message) */}
      {enginePopoverOpen && canSwitchEngineDirectly && (
        <div
          className="composer-picker-popover composer-engine-popover"
          role="listbox"
          aria-label="切换当前空会话引擎"
        >
          <div className="composer-picker-list">
            {(
              [
                {
                  id: 'agy' as EngineId,
                  primary: 'Antigravity',
                  secondary: 'AGY',
                  description: 'Antigravity CLI (agy acp)'
                },
                {
                  id: 'codex' as EngineId,
                  primary: 'OpenAI Codex',
                  secondary: 'Codex',
                  description: 'Codex CLI (codex app-server)'
                }
              ] as const
            ).map((item) => {
              const selected = session.engine === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`composer-picker-option${selected ? ' is-selected' : ''}`}
                  onClick={() => selectDirectEngine(item.id)}
                >
                  <div className="composer-picker-option-main">
                    <div className="composer-picker-option-title">
                      <span>{item.primary}</span>
                      <span className="composer-picker-secondary-badge">{item.secondary}</span>
                    </div>
                    <div className="composer-picker-option-desc">{item.description}</div>
                  </div>
                  {selected && <Check size={13} className="composer-picker-check" />}
                </button>
              )
            })}
          </div>
          <div className="composer-picker-footer-hint">
            未发送消息前可直接切换引擎；发送后仍可通过交接包切换
          </div>
        </div>
      )}

      {/* Antigravity-style Model Picker Popover */}
      {modelPopoverOpen && (
        <ModelPickerPopover
          engine={session.engine}
          selectedModelId={session.model}
          models={models}
          loading={modelsLoading}
          ariaLabel="切换当前会话模型"
          selectedServiceTier={serviceTier}
          onSelectServiceTier={
            onServiceTierChange ? (tier) => void onServiceTierChange(tier) : undefined
          }
          selectedReasoningSummary={reasoningSummary}
          onSelectReasoningSummary={
            onReasoningSummaryChange
              ? (summary) => void onReasoningSummaryChange(summary)
              : undefined
          }
          onSelect={selectModelId}
          onRefresh={onRefreshModels}
          onClose={() => {
            setOpenPopover(null)
            focusTextarea()
          }}
        />
      )}

      {/* Always-on Skill Selector Popover (dedicated, searchable, compact) */}
      {skillPopoverOpen && onPinnedSkillChange && (
        <div
          className="composer-picker-popover composer-skills-popover"
          role="dialog"
          aria-label="选择会话常驻技能"
        >
          <div className="composer-skills-head">
            <div className="composer-skills-head-title">
              <span className="composer-picker-section-title" style={{ padding: 0 }}>
                常驻技能
              </span>
              <span className="composer-skills-count">
                {(composerCatalog?.skills ?? []).length}
              </span>
            </div>
            <div className="composer-skills-head-actions">
              {pinnedSkill && (
                <button
                  type="button"
                  className="composer-collab-skill-clear-btn"
                  onClick={() => {
                    void onPinnedSkillChange(null)
                    setOpenPopover(null)
                    focusTextarea()
                  }}
                >
                  解除常驻
                </button>
              )}
              <button
                type="button"
                className="composer-popup-refresh-btn"
                title="重新扫描本地 Skills"
                disabled={catalogLoading}
                onClick={() => refreshComposerCatalog()}
              >
                <RefreshCw size={11} className={catalogLoading ? 'spin' : ''} />
              </button>
            </div>
          </div>

          {(composerCatalog?.skills ?? []).length > 0 && (
            <div className="composer-picker-search">
              <Search size={12} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
              <input
                ref={skillSearchRef}
                type="text"
                value={skillQuery}
                placeholder="搜索技能名称、命令或用途…"
                aria-label="搜索常驻技能"
                onChange={(e) => setSkillQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setOpenPopover(null)
                    focusTextarea()
                  }
                }}
              />
              {skillQuery && (
                <button
                  type="button"
                  className="composer-skills-search-clear"
                  title="清空搜索"
                  aria-label="清空搜索"
                  onClick={() => {
                    setSkillQuery('')
                    skillSearchRef.current?.focus()
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )}

          {(composerCatalog?.skills ?? []).length === 0 ? (
            <div className="composer-collab-skills-empty">
              未扫描到可用技能（也可在输入框键入 {session.engine === 'codex' ? '$' : '/'} 选择技能后点图钉固定）
            </div>
          ) : filteredCatalogSkills.length === 0 ? (
            <div className="composer-collab-skills-empty">
              未找到匹配「{skillQuery.trim()}」的技能
            </div>
          ) : (
            <div
              className="composer-picker-list composer-skills-list"
              role="listbox"
              aria-label="常驻技能列表"
            >
              {filteredCatalogSkills.map((skill) => {
                const isPinned = Boolean(
                  pinnedSkill && pinnedSkill.name.toLowerCase() === skill.name.toLowerCase()
                )
                const cmdText = formatPinnedSkillCommand(session.engine, skill.name)
                return (
                  <button
                    key={skill.id}
                    type="button"
                    role="option"
                    aria-selected={isPinned}
                    title={
                      skill.description
                        ? `${skill.label || skill.name} (${cmdText})\n${skill.description}`
                        : `${skill.label || skill.name} (${cmdText})`
                    }
                    className={`composer-picker-option composer-skill-option${
                      isPinned ? ' is-selected' : ''
                    }`}
                    onClick={() => handleTogglePinSkillFromCatalog(skill)}
                  >
                    <span
                      className={`composer-skill-option-icon${isPinned ? ' is-pinned' : ''}`}
                      aria-hidden="true"
                    >
                      <Pin size={12} />
                    </span>
                    <div className="composer-picker-option-main">
                      <div className="composer-picker-option-title composer-skill-option-title">
                        <span className="ellipsis">{skill.label || skill.name}</span>
                        <span className="composer-picker-secondary-badge">{cmdText}</span>
                      </div>
                      {skill.description && (
                        <div className="composer-picker-option-desc composer-skill-option-desc">
                          {skill.description}
                        </div>
                      )}
                    </div>
                    {isPinned && <Check size={13} className="composer-picker-check" />}
                  </button>
                )
              })}
            </div>
          )}

          <div className="composer-picker-footer-hint">
            持久绑定当前会话 · 严格服从只读/审批权限锁 · 单轮模式请直接输入 /
          </div>
        </div>
      )}

      {/* Antigravity-style Compact Permission Mode Popover */}
      {modePopoverOpen && (
        <div
          className="composer-picker-popover composer-mode-popover"
          role="listbox"
          aria-label="切换会话权限模式"
        >
          {isAutoModeDegraded && (
            <div className="composer-mode-degraded-note" role="status">
              <Lock size={12} style={{ flexShrink: 0 }} />
              <span>{degradedModeReason}</span>
            </div>
          )}
          <div className="composer-picker-list">
            {COMPOSER_MODES.map((item, idx) => {
              const disabled =
                (item.id === 'auto' && !canUseAutoMode) ||
                (item.id === 'turbo' && !canUseTurboMode)
              const disabledReason =
                item.id === 'turbo'
                  ? (turboModeReason ?? '远端策略已禁用')
                  : (autoModeReason ?? '远端策略已禁用')
              const selected = session.mode === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  className={`composer-picker-option composer-mode-option tone-${item.tone}${
                    selected ? ' is-selected' : ''
                  }${idx === modeHighlightIdx ? ' is-highlighted' : ''}`}
                  onMouseEnter={() => setModeHighlightIdx(idx)}
                  onClick={() => selectPermissionMode(item.id)}
                >
                  <span className={`composer-mode-option-icon tone-${item.tone}`}>
                    {renderModeIcon(item.id, 13)}
                  </span>
                  <div className="composer-picker-option-main">
                    <div className="composer-picker-option-title">
                      <span>{item.label}</span>
                    </div>
                    <span className="composer-picker-option-desc ellipsis">
                      {disabled ? disabledReason : item.shortDescription}
                    </span>
                  </div>
                  {selected && (
                    <Check size={13} className="composer-picker-check" aria-hidden="true" />
                  )}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Unified Plus Action Menu Popover (Codex / Antigravity style) */}
      {plusPopoverOpen && (
        <ComposerPlusMenu
          engine={session.engine}
          hasProject={Boolean(projectId)}
          vcsDirtyCount={vcsDirtyCount || vcsFilesCount}
          isPlanMode={session.mode === 'read-only'}
          onPickImages={onPickImages}
          onTriggerAt={onTriggerAt}
          onTriggerSlash={onTriggerSlash}
          onTriggerSkill={onTriggerSkill}
          onInsertVcsChanges={vcsFilesCount > 0 ? onInsertVcsChanges : undefined}
          onTogglePlanMode={onTogglePlanMode}
          onCompactContext={onCompactContext ? () => void onCompactContext() : undefined}
          compactDisabled={isSending}
          isCompacting={isCompacting}
          onOpenSwitchEngine={onOpenSwitchEngine}
          switchDisabled={isSending || isCompacting}
          onExportMarkdown={onExportMarkdown}
          exportDisabled={!canExport}
          onClose={() => setOpenPopover(null)}
        />
      )}
    </>
  )
}

export interface ComposerToolbarProps {
  session: Session
  models: ModelOption[]
  modelPendingNextTurn: boolean
  serviceTier: string | null
  reasoningSummary: ReasoningSummaryLevel | null
  onServiceTierChange?: (serviceTier: string | null) => void | Promise<void>
  canSwitchEngineDirectly: boolean
  onOpenSwitchEngine?: () => void
  pinnedSkill: PinnedSkillBinding | null
  pinnedSkillCommand: string
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  openPopover: ComposerPopoverKind
  setOpenPopover: React.Dispatch<React.SetStateAction<ComposerPopoverKind>>
  clearActiveToken: () => void
  onTogglePlusPopover: () => void
  onToggleTemplatesPopover: () => void
  promptTemplateCount?: number
  onToggleEnginePopover: () => void
  onToggleModelPopover: () => void
  onToggleSkillPopover: () => void
  onToggleModePopover: () => void
  onToggleContextPopover: () => void
  isAutoModeDegraded: boolean
  degradedModeReason: string
  contextMetrics: ComposerContextViewModel
  onCompactContext?: () => void | Promise<void>
  isSending: boolean
  isCompacting: boolean
  isCompactAndSending: boolean
  aborting: boolean
  hasConversation: boolean
  stagingCount: number
  hasEditResendState: boolean
  stashedItems: PromptStashItem[]
  hasStashableContent: boolean
  onStashDraft?: () => void
  sendOnEnter: boolean
  effectiveRunningMode: RunningSendMode
  canSwitchRunningMode: boolean
  selectRunningSendMode: (next: RunningSendMode) => void
  canSubmitBtw: boolean
  onBtwSubmit?: () => void | Promise<void>
  canUseSteerAction: boolean
  canUseEnqueueAction: boolean
  canSteer: boolean
  canEnqueue: boolean
  canSend: boolean
  hasQueueableContent: boolean
  steeringInFlight: boolean
  dispatchSteerOrSlashQueue: () => void
  onSteer?: () => void | Promise<void>
  onEnqueue?: () => void | Promise<void>
  onAbortClick: () => void | Promise<void>
  onSend: () => void | Promise<void>
  onSendAndMoveOn?: () => void | Promise<void>
  onCompactAndSend?: () => void | Promise<void>
  nextActionableLabel: string | null
}

export const ComposerToolbar: React.FC<ComposerToolbarProps> = ({
  session,
  models,
  modelPendingNextTurn,
  serviceTier,
  reasoningSummary,
  onServiceTierChange,
  canSwitchEngineDirectly,
  onOpenSwitchEngine,
  pinnedSkill,
  pinnedSkillCommand,
  onPinnedSkillChange,
  openPopover,
  setOpenPopover,
  clearActiveToken,
  onTogglePlusPopover,
  onToggleTemplatesPopover,
  promptTemplateCount = 0,
  onToggleEnginePopover,
  onToggleModelPopover,
  onToggleSkillPopover,
  onToggleModePopover,
  onToggleContextPopover,
  isAutoModeDegraded,
  degradedModeReason,
  contextMetrics,
  onCompactContext,
  isSending,
  isCompacting,
  isCompactAndSending,
  aborting,
  hasConversation,
  stagingCount,
  hasEditResendState,
  stashedItems,
  hasStashableContent,
  onStashDraft,
  sendOnEnter,
  effectiveRunningMode,
  canSwitchRunningMode,
  selectRunningSendMode,
  canSubmitBtw,
  onBtwSubmit,
  canUseSteerAction,
  canUseEnqueueAction,
  canSteer,
  canEnqueue,
  canSend,
  hasQueueableContent,
  steeringInFlight,
  dispatchSteerOrSlashQueue,
  onSteer,
  onEnqueue,
  onAbortClick,
  onSend,
  onSendAndMoveOn,
  onCompactAndSend,
  nextActionableLabel
}) => {
  const plusPopoverOpen = openPopover === 'plus'
  const templatesPopoverOpen = openPopover === 'templates'
  const enginePopoverOpen = openPopover === 'engine'
  const modelPopoverOpen = openPopover === 'model'
  const skillPopoverOpen = openPopover === 'skills'
  const modePopoverOpen = openPopover === 'mode'
  const contextPopoverOpen = openPopover === 'context'
  const sendPopoverOpen = openPopover === 'send'

  const modelDisplay = useMemo(
    () => resolveModelDisplay(session.model, models, session.engine),
    [session.model, models, session.engine]
  )
  const modelTriggerBrand = useMemo(
    () =>
      session.model
        ? detectModelBrand(session.model, modelDisplay.primary, session.engine)
        : 'default',
    [session.model, modelDisplay.primary, session.engine]
  )
  const modeMeta = useMemo(() => getComposerModeMeta(session.mode), [session.mode])

  const {
    contextSeverity,
    contextTooltip,
    ringRadius,
    ringCircumference,
    ringOffset,
    contextPillLabel,
    hasKnownWindow,
    contextPct,
    usage,
    compactAndSendHint
  } = contextMetrics

  return (
    <div className="composer-toolbar">
      <div className="composer-toolbar-left">
        {/* Unified + Action Menu (Image / @Context / /Commands / Skills / Plan Mode) */}
        <button
          type="button"
          className={`composer-tool-btn composer-tool-icon composer-plus-btn${
            plusPopoverOpen ? ' active' : ''
          }`}
          aria-haspopup="menu"
          aria-expanded={plusPopoverOpen}
          aria-label="添加图片、引用上下文或快捷操作"
          title="添加图片、引用文件 (@)、命令与技能 (/)、规划模式"
          onClick={onTogglePlusPopover}
        >
          <Plus size={15} strokeWidth={2.1} />
        </button>

        {/* Dedicated Quick Prompt Templates Picker Trigger (Ctrl+/) */}
        <button
          type="button"
          className={`composer-tool-btn composer-template-trigger-btn${
            templatesPopoverOpen ? ' active' : ''
          }`}
          aria-haspopup="dialog"
          aria-expanded={templatesPopoverOpen}
          aria-label="打开快捷提示词模板选择器"
          title={
            promptTemplateCount > 0
              ? `快捷提示词模板（共 ${promptTemplateCount} 条 · Ctrl+/ 按用途检索插入）`
              : '快捷提示词模板（Ctrl+/ 打开或前往配置）'
          }
          onMouseDown={(e) => {
            // Preserve current textarea caret/selection before clicking toolbar trigger
            e.preventDefault()
          }}
          onClick={onToggleTemplatesPopover}
        >
          <FileText size={13} />
          <span className="composer-template-trigger-label">模板</span>
        </button>

        {/* Inline Engine Trigger (direct switch on empty session; handoff switch after first turn) */}
        {(canSwitchEngineDirectly || onOpenSwitchEngine) && (
          <button
            type="button"
            className={`composer-picker-trigger composer-engine-trigger engine-${session.engine}${
              enginePopoverOpen ? ' open' : ''
            }`}
            aria-haspopup={canSwitchEngineDirectly ? 'listbox' : 'dialog'}
            aria-expanded={canSwitchEngineDirectly ? enginePopoverOpen : undefined}
            disabled={isSending || isCompacting}
            title={
              canSwitchEngineDirectly
                ? `切换引擎（当前：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}，首条消息前可直接更改）`
                : `当前引擎：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}（点击通过交接包切换引擎）`
            }
            onClick={onToggleEnginePopover}
          >
            <span className="composer-engine-dot" aria-hidden="true" />
            <span className="composer-picker-primary">
              {session.engine === 'agy' ? 'AGY' : 'Codex'}
            </span>
            {canSwitchEngineDirectly ? (
              <ChevronDown
                size={11}
                className={`composer-picker-chevron${enginePopoverOpen ? ' open' : ''}`}
                aria-hidden="true"
              />
            ) : (
              <ArrowLeftRight size={11} className="composer-picker-chevron" aria-hidden="true" />
            )}
          </button>
        )}

        {/* Inline Model Picker Trigger */}
        <button
          type="button"
          className={`composer-picker-trigger composer-model-trigger${
            modelPopoverOpen ? ' open' : ''
          }${modelPendingNextTurn ? ' is-next-turn-pending' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={modelPopoverOpen}
          title={
            `切换模型（当前：${
              session.model ??
              `默认模型 (${modelDisplay.defaultModelLabel ?? session.engine.toUpperCase()})`
            }` +
            (session.engine === 'codex' && reasoningSummary
              ? ` · 思考摘要：${formatReasoningSummaryLabel(reasoningSummary)}`
              : '') +
            (modelPendingNextTurn ? ' · 已切换，将在下一回合生效' : '') +
            '）'
          }
          onClick={onToggleModelPopover}
        >
          {session.model ? (
            <ModelBrandIcon brand={modelTriggerBrand} size={13} />
          ) : (
            <Sparkles
              size={13}
              className={`composer-model-sparkle ${session.engine}`}
              aria-hidden="true"
            />
          )}
          <span className="composer-picker-primary ellipsis">{modelDisplay.primary}</span>
          {modelDisplay.secondary &&
            (!((canSwitchEngineDirectly || onOpenSwitchEngine) && modelDisplay.isDefault) ||
              Boolean(modelDisplay.defaultModelLabel)) && (
              <span className="composer-picker-secondary">{modelDisplay.secondary}</span>
            )}
          {modelPendingNextTurn && (
            <span
              className="composer-model-next-turn-badge"
              title="当前回合继续使用原模型，新模型将在下一回合生效"
            >
              下回合生效
            </span>
          )}
          <ChevronDown
            size={12}
            className={`composer-picker-chevron${modelPopoverOpen ? ' open' : ''}`}
            aria-hidden="true"
          />
        </button>

        {/* Lightweight Codex Service Tier Quick Switcher (shown when model exposes serviceTiers) */}
        {session.engine === 'codex' &&
          onServiceTierChange &&
          (() => {
            const { tiers, defaultServiceTier } = resolveModelServiceTiers(session.model, models)
            if (tiers.length === 0) return null
            const activeTier = tiers.find((t) => t.id === serviceTier) ?? null
            const isHighCost = isHighCostServiceTier(serviceTier, activeTier?.name)
            const tierLabel = serviceTier ? formatServiceTierLabel(serviceTier, tiers) : '默认速度'
            const cycleOrder: Array<string | null> = [null, ...tiers.map((t) => t.id)]
            const curIdx = cycleOrder.indexOf(serviceTier ?? null)
            const nextTier = cycleOrder[(curIdx + 1) % cycleOrder.length] ?? null
            return (
              <button
                type="button"
                className={`composer-picker-trigger composer-tier-trigger${
                  serviceTier ? ' is-active' : ''
                }${isHighCost ? ' is-high-cost' : ''}`}
                title={[
                  `Codex 速度档位：${tierLabel}${
                    !serviceTier && defaultServiceTier ? `（${defaultServiceTier}）` : ''
                  }`,
                  activeTier?.description ?? '',
                  isHighCost ? '高消耗提示：高速档位会加速额度与消费消耗' : '',
                  '点击快速切换档位（或在模型面板精细调整）'
                ]
                  .filter(Boolean)
                  .join(' · ')}
                aria-label={`切换 Codex 速度档位（当前：${tierLabel}）`}
                onClick={() => void onServiceTierChange(nextTier)}
              >
                <Zap size={11} aria-hidden="true" />
                <span className="composer-tier-label">{tierLabel}</span>
              </button>
            )
          })()}

        {/* Lightweight Always-on Skill Selector (single-turn modes live under / completion) */}
        {onPinnedSkillChange && (
          <button
            type="button"
            className={`composer-picker-trigger composer-skill-trigger${
              pinnedSkill ? ' has-pinned-skill' : ''
            }${skillPopoverOpen ? ' open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={skillPopoverOpen}
            title={
              pinnedSkill
                ? `常驻技能：${pinnedSkillCommand} · 点击切换或解除`
                : '设置当前会话常驻技能（单轮模式请直接输入 /）'
            }
            onClick={onToggleSkillPopover}
          >
            <Pin size={12} aria-hidden="true" />
            <span className="composer-skill-label">
              {pinnedSkill ? pinnedSkill.label || pinnedSkill.name : '技能'}
            </span>
          </button>
        )}
      </div>

      <div className="composer-toolbar-right">
        {/* Compact Inline Permission Mode Trigger (Antigravity-style) */}
        <button
          type="button"
          className={`composer-picker-trigger composer-mode-trigger tone-${modeMeta.tone}${
            isAutoModeDegraded ? ' is-degraded' : ''
          }${modePopoverOpen ? ' open' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={modePopoverOpen}
          title={
            isAutoModeDegraded
              ? `权限模式：${modeMeta.label}（${degradedModeReason}，点击可切换）`
              : `权限模式：${modeMeta.label}（${modeMeta.shortDescription}，点击切换）`
          }
          onClick={onToggleModePopover}
        >
          {renderModeIcon(session.mode, 13)}
          <span className="composer-picker-primary">{modeMeta.label}</span>
          {isAutoModeDegraded && (
            <span className="composer-mode-degraded-badge">
              <Lock size={10} aria-hidden="true" />
              <span>降级锁定</span>
            </span>
          )}
          <ChevronDown
            size={11}
            className={`composer-picker-chevron${modePopoverOpen ? ' open' : ''}`}
            aria-hidden="true"
          />
        </button>

        {/* Session-Level Context Window & Usage Pill */}
        <button
          type="button"
          className={`composer-context-pill ${contextSeverity} ${contextPopoverOpen ? 'open' : ''}`}
          title={contextTooltip}
          onClick={onToggleContextPopover}
        >
          <svg className="context-ring" viewBox="0 0 16 16" aria-hidden="true">
            <circle className="context-ring-track" cx="8" cy="8" r={ringRadius} />
            <circle
              className={`context-ring-fill ${contextSeverity}`}
              cx="8"
              cy="8"
              r={ringRadius}
              strokeDasharray={ringCircumference}
              strokeDashoffset={ringOffset}
            />
          </svg>
          <span className="composer-context-text">{contextPillLabel}</span>
          {hasKnownWindow && <span className="composer-context-pct">{contextPct}%</span>}
          {!hasKnownWindow && (usage?.totalTokens ?? 0) > 0 && (
            <span className="composer-context-pct">
              ↑{formatTokenCompact(usage?.inputTokens)} ↓{formatTokenCompact(usage?.outputTokens)}
            </span>
          )}
        </button>

        {(contextSeverity !== 'normal' || isCompacting) && onCompactContext && (
          <button
            type="button"
            className={`composer-compact-quick-btn${isCompacting ? ' is-compacting' : ''}`}
            disabled={isSending || isCompacting}
            title={
              isCompacting
                ? '正在压缩上下文并生成 Checkpoint…'
                : '上下文接近上限，一键压缩释放窗口 (/compact)'
            }
            onClick={() => void onCompactContext()}
          >
            {isCompacting ? <Loader2 size={12} className="spin" /> : <Minimize2 size={12} />}
            <span className="composer-compact-label">{isCompacting ? '压缩中…' : '压缩'}</span>
          </button>
        )}

        {onStashDraft && !hasEditResendState && (
          <button
            type="button"
            className="composer-hint-btn composer-stash-trigger"
            disabled={!hasStashableContent || stagingCount > 0}
            title={
              stashedItems.length >= MAX_STASH_ITEMS_PER_SESSION
                ? `暂存箱已满（${stashedItems.length}/${MAX_STASH_ITEMS_PER_SESSION}），请先恢复或删除旧暂存`
                : hasStashableContent
                  ? `暂存当前草稿到暂存箱（保留缩进与附件，当前 ${stashedItems.length}/${MAX_STASH_ITEMS_PER_SESSION}）`
                  : '输入草稿或添加附件后可一键暂存'
            }
            aria-label="暂存当前草稿"
            onClick={onStashDraft}
          >
            <Archive size={11} />
            <span>暂存</span>
          </button>
        )}

        {isSending ? (
          <div className="composer-running-actions">
            {canSubmitBtw ? (
              <button
                type="button"
                className="composer-send-btn composer-btw-btn"
                title={
                  sendOnEnter
                    ? '在右侧侧聊窗口直接回复 (/btw) (Enter) · 不打断主线且不走插队'
                    : '在右侧侧聊窗口直接回复 (/btw) (Ctrl+Enter) · 不打断主线且不走插队'
                }
                aria-label="在右侧侧聊窗口回复"
                data-testid="composer-btw-btn"
                onClick={() => {
                  setOpenPopover(null)
                  clearActiveToken()
                  void onBtwSubmit?.()
                }}
              >
                <MessagesSquare size={14} />
              </button>
            ) : (
              <>
                {canSwitchRunningMode && !isCompacting && (
                  <div
                    className="composer-running-mode-switch"
                    role="radiogroup"
                    aria-label="运行中发送方式"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={effectiveRunningMode === 'steer'}
                      className={`composer-running-mode-option is-steer${
                        effectiveRunningMode === 'steer' ? ' is-active' : ''
                      }`}
                      title="补充当前轮 · 不中断正在执行的工具，下一步推理生效"
                      aria-label="切换为补充当前轮"
                      onClick={() => selectRunningSendMode('steer')}
                    >
                      <CornerDownRight size={12} aria-hidden="true" />
                      {effectiveRunningMode === 'steer' && (
                        <span className="composer-running-mode-label">补充</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={effectiveRunningMode === 'enqueue'}
                      className={`composer-running-mode-option is-enqueue${
                        effectiveRunningMode === 'enqueue' ? ' is-active' : ''
                      }`}
                      title="加入队列 · 等待本轮完整结束后开启下一轮"
                      aria-label="切换为加入队列"
                      onClick={() => selectRunningSendMode('enqueue')}
                    >
                      <ListPlus size={12} aria-hidden="true" />
                      {effectiveRunningMode === 'enqueue' && (
                        <span className="composer-running-mode-label">队列</span>
                      )}
                    </button>
                  </div>
                )}
                {!hasEditResendState && effectiveRunningMode === 'steer' && canUseSteerAction && (
                  <button
                    type="button"
                    className="composer-send-btn composer-steer-btn"
                    disabled={!canSteer}
                    title={
                      isCompacting
                        ? '正在压缩上下文，点击后将自动转入压缩后待发队列'
                        : steeringInFlight
                          ? '正在将补充指令注入当前回合…'
                          : stagingCount > 0
                            ? '正在暂存图片附件，请稍候完成后补充'
                            : !hasQueueableContent
                              ? '补充当前轮：输入补充约束或纠偏指令，不打断正在执行的工具，下一步推理生效'
                              : sendOnEnter
                                ? `补充当前轮 (Enter / Ctrl+Enter) · 不中断正在执行的工具，下一步推理生效${canUseEnqueueAction ? '；Alt+Enter 加入队列' : ''}`
                                : `补充当前轮 (Ctrl+Enter) · 不中断正在执行的工具，下一步推理生效${canUseEnqueueAction ? '；Alt+Enter 加入队列' : ''}`
                    }
                    aria-label="补充当前轮"
                    onClick={() => dispatchSteerOrSlashQueue()}
                  >
                    {steeringInFlight ? (
                      <Loader2 size={14} className="spin" />
                    ) : (
                      <CornerDownRight size={14} />
                    )}
                  </button>
                )}
                {!hasEditResendState &&
                  effectiveRunningMode === 'enqueue' &&
                  canUseEnqueueAction && (
                    <button
                      type="button"
                      className="composer-send-btn composer-enqueue-btn"
                      disabled={!canEnqueue}
                      title={
                        stagingCount > 0
                          ? '正在暂存图片附件，请稍候完成后加入队列'
                          : !hasQueueableContent
                            ? '加入队列：输入追问内容或添加图片后可一键加入待发队列'
                            : canUseSteerAction
                              ? sendOnEnter
                                ? '加入队列 (Enter / Ctrl+Enter) · 等待本轮完整结束后开启下一轮；Alt+Enter 补充当前轮'
                                : '加入队列 (Ctrl+Enter) · 等待本轮完整结束后开启下一轮；Alt+Enter 补充当前轮'
                              : sendOnEnter
                                ? '加入队列 (Enter / Ctrl+Enter) · 当前引擎暂不支持运行中无损补充，将等待本轮结束后自动发送'
                                : '加入队列 (Ctrl+Enter) · 当前引擎暂不支持运行中无损补充，将等待本轮结束后自动发送'
                      }
                      aria-label="加入待发队列"
                      onClick={() => void onEnqueue?.()}
                    >
                      <ListPlus size={14} />
                    </button>
                  )}
              </>
            )}
            <button
              type="button"
              className={`composer-send-btn stop${aborting ? ' is-aborting' : ''}`}
              disabled={aborting}
              title={aborting ? '正在中断生成…' : '停止生成'}
              aria-label={aborting ? '正在中断生成' : '停止生成'}
              onClick={() => void onAbortClick()}
            >
              {aborting ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Square size={12} fill="currentColor" />
              )}
            </button>
          </div>
        ) : canSubmitBtw ? (
          <button
            type="button"
            className="composer-send-btn composer-btw-btn"
            title={
              sendOnEnter
                ? '在右侧侧聊窗口直接回复 (/btw) (Enter) · 不打断主线且不走插队'
                : '在右侧侧聊窗口直接回复 (/btw) (Ctrl+Enter) · 不打断主线且不走插队'
            }
            aria-label="在右侧侧聊窗口回复"
            data-testid="composer-btw-btn"
            onClick={() => {
              setOpenPopover(null)
              clearActiveToken()
              void onBtwSubmit?.()
            }}
          >
            <MessagesSquare size={14} />
          </button>
        ) : isCompacting && !hasEditResendState && (canUseSteerAction || canUseEnqueueAction) ? (
          <button
            type="button"
            className={`composer-send-btn ${canUseSteerAction ? 'composer-steer-btn' : 'composer-enqueue-btn'}`}
            disabled={canUseSteerAction ? !canSteer : !canEnqueue}
            title="正在压缩上下文，点击后消息将在压缩完成后自动发送"
            aria-label="压缩完成后自动发送"
            onClick={() => {
              if (canUseSteerAction) {
                void onSteer?.()
              } else {
                void onEnqueue?.()
              }
            }}
          >
            {canUseSteerAction ? <CornerDownRight size={14} /> : <ListPlus size={14} />}
          </button>
        ) : (onSendAndMoveOn || (onCompactAndSend && hasConversation)) && !hasEditResendState ? (
          <div className="composer-send-group">
            {compactAndSendHint.recommended && onCompactAndSend && canSend && (
              <button
                type="button"
                className="composer-compact-send-btn"
                disabled={!canSend}
                title={
                  compactAndSendHint.reason === 'high-context'
                    ? `当前上下文已达 ${contextPct}%，点击先压缩上下文再自动发送（压缩失败保留草稿与附件）`
                    : '当前会话闲置较久，点击先压缩上下文再自动发送（压缩失败保留草稿与附件）'
                }
                aria-label="压缩并发送"
                onClick={() => {
                  setOpenPopover(null)
                  void onCompactAndSend()
                }}
              >
                <Minimize2 size={12} />
                <span>压缩并发送</span>
              </button>
            )}
            <div className="composer-send-split" data-testid="composer-send-split">
              <button
                type="button"
                className="composer-send-btn is-split-main"
                disabled={!canSend}
                title={
                  stagingCount > 0
                    ? '正在暂存图片附件，请稍候完成后发送'
                    : isCompacting || isCompactAndSending
                      ? '正在压缩上下文，完成后方可发送'
                      : sendOnEnter
                        ? '发送 (Enter) · Ctrl+Shift+Enter 发送并切下一待处理会话'
                        : '发送 (Ctrl+Enter) · Ctrl+Shift+Enter 发送并切下一待处理会话'
                }
                aria-label="发送消息"
                onClick={() => {
                  setOpenPopover(null)
                  void onSend()
                }}
              >
                <ArrowUp size={16} strokeWidth={2.4} />
              </button>
              <button
                type="button"
                className={`composer-send-split-caret${sendPopoverOpen ? ' is-open' : ''}`}
                disabled={!canSend}
                aria-haspopup="menu"
                aria-expanded={sendPopoverOpen}
                aria-label="更多发送选项"
                title="更多发送方式（发送并切下一待处理会话 / 压缩并发送）"
                onClick={() => {
                  clearActiveToken()
                  setOpenPopover((cur) => (cur === 'send' ? null : 'send'))
                }}
              >
                <ChevronDown size={11} />
              </button>
              {sendPopoverOpen && (
                <div
                  className="composer-send-menu"
                  role="menu"
                  aria-label="发送选项"
                  data-testid="composer-send-menu"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="composer-send-menu-item"
                    disabled={!canSend}
                    onClick={() => {
                      setOpenPopover(null)
                      void onSend()
                    }}
                  >
                    <span className="composer-send-menu-row">
                      <span className="composer-send-menu-label">发送消息</span>
                      <kbd className="composer-send-menu-kbd">
                        {sendOnEnter ? 'Enter' : 'Ctrl+↵'}
                      </kbd>
                    </span>
                  </button>
                  {onCompactAndSend && hasConversation && (
                    <button
                      type="button"
                      role="menuitem"
                      className="composer-send-menu-item"
                      disabled={!canSend}
                      onClick={() => {
                        setOpenPopover(null)
                        void onCompactAndSend()
                      }}
                    >
                      <span className="composer-send-menu-row">
                        <span className="composer-send-menu-label">压缩并发送</span>
                        {compactAndSendHint.recommended && (
                          <span className="composer-send-menu-rec">推荐</span>
                        )}
                      </span>
                      <span className="composer-send-menu-sub ellipsis">
                        {compactAndSendHint.reason === 'high-context'
                          ? `上下文已达 ${contextPct}% · 先 /compact 再自动发送（失败保留草稿）`
                          : compactAndSendHint.reason === 'long-idle'
                            ? '会话闲置较久 · 先 /compact 再自动发送（失败保留草稿）'
                            : '先执行 /compact 生成 Checkpoint，成功后自动发送'}
                      </span>
                    </button>
                  )}
                  {onSendAndMoveOn && (
                    <button
                      type="button"
                      role="menuitem"
                      className="composer-send-menu-item"
                      disabled={!canSend}
                      onClick={() => {
                        setOpenPopover(null)
                        void onSendAndMoveOn()
                      }}
                    >
                      <span className="composer-send-menu-row">
                        <span className="composer-send-menu-label">发送并切到下一待处理会话</span>
                        <kbd className="composer-send-menu-kbd">Ctrl+Shift+↵</kbd>
                      </span>
                      <span className="composer-send-menu-sub ellipsis">
                        {nextActionableLabel ?? '当前无其他待审批/待处理会话'}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="composer-send-btn"
            disabled={!canSend}
            title={
              stagingCount > 0
                ? '正在暂存图片附件，请稍候完成后发送'
                : isCompacting
                  ? '正在压缩上下文，完成后方可发送'
                  : hasEditResendState
                    ? sendOnEnter
                      ? '确认编辑并重发（将清除该消息及后续聊天记录）(Enter)'
                      : '确认编辑并重发（将清除该消息及后续聊天记录）(Ctrl+Enter)'
                    : sendOnEnter
                      ? '发送 (Enter)'
                      : '发送 (Ctrl+Enter)'
            }
            aria-label={hasEditResendState ? '确认编辑并重发' : '发送消息'}
            onClick={() => void onSend()}
          >
            <ArrowUp size={16} strokeWidth={2.4} />
          </button>
        )}
      </div>
    </div>
  )
}
