import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronRight,
  Cpu,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
  Zap
} from 'lucide-react'
import type { EngineId, ModelOption, ReasoningSummaryLevel } from '@shared/events'
import {
  buildModelPickerGroups,
  CODEX_REASONING_SUMMARY_OPTIONS,
  isHighCostServiceTier,
  resolveModelServiceTiers,
  type ModelBrand,
  type ModelPickerGroup
} from '../utils/composerPickerHelpers'

export function ModelBrandIcon({
  brand,
  size = 15
}: {
  brand: ModelBrand
  size?: number
}) {
  if (brand === 'gemini') {
    const gradId = `pb-gemini-grad-${size}`
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className="model-brand-icon is-gemini"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#f59e0b" />
            <stop offset="38%" stopColor="#10b981" />
            <stop offset="72%" stopColor="#3b82f6" />
            <stop offset="100%" stopColor="#a855f7" />
          </linearGradient>
        </defs>
        <path
          d="M12 2C12.6 7.4 16.6 11.4 22 12C16.6 12.6 12.6 16.6 12 22C11.4 16.6 7.4 12.6 2 12C7.4 11.4 11.4 7.4 12 2Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    )
  }

  if (brand === 'claude') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className="model-brand-icon is-claude"
        aria-hidden="true"
      >
        <g stroke="#e07a5f" strokeWidth="2.1" strokeLinecap="round">
          <line x1="12" y1="3" x2="12" y2="9.2" />
          <line x1="12" y1="14.8" x2="12" y2="21" />
          <line x1="3" y1="12" x2="9.2" y2="12" />
          <line x1="14.8" y1="12" x2="21" y2="12" />
          <line x1="5.6" y1="5.6" x2="10" y2="10" />
          <line x1="14" y1="14" x2="18.4" y2="18.4" />
          <line x1="18.4" y1="5.6" x2="14" y2="10" />
          <line x1="10" y1="14" x2="5.6" y2="18.4" />
        </g>
        <circle cx="12" cy="12" r="2.1" fill="#e07a5f" />
      </svg>
    )
  }

  if (brand === 'openai') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className="model-brand-icon is-openai"
        aria-hidden="true"
      >
        <path
          d="M12 2.8L19.9 7.4V16.6L12 21.2L4.1 16.6V7.4L12 2.8Z"
          stroke="#34d399"
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12" r="3.1" stroke="#34d399" strokeWidth="1.8" />
      </svg>
    )
  }

  if (brand === 'orchestrator') {
    return (
      <span className="model-brand-icon is-orchestrator" aria-hidden="true">
        <Layers size={Math.max(12, size - 2)} />
      </span>
    )
  }

  if (brand === 'custom') {
    return (
      <span className="model-brand-icon is-custom" aria-hidden="true">
        <Sparkles size={Math.max(12, size - 2)} />
      </span>
    )
  }

  return (
    <span className="model-brand-icon is-default" aria-hidden="true">
      <Cpu size={Math.max(12, size - 2)} />
    </span>
  )
}

export interface ModelPickerPopoverProps {
  engine: EngineId
  selectedModelId: string | null
  models: ModelOption[]
  loading?: boolean
  ariaLabel?: string
  selectedServiceTier?: string | null
  onSelectServiceTier?: (tierId: string | null) => void
  selectedReasoningSummary?: ReasoningSummaryLevel | null
  onSelectReasoningSummary?: (summary: ReasoningSummaryLevel | null) => void
  onSelect: (modelId: string | null) => void
  onRefresh?: () => void
  onClose?: () => void
}

interface SubmenuCoords {
  top: number
  left: number
  placement: 'right' | 'left'
}

export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = ({
  engine,
  selectedModelId,
  models,
  loading = false,
  ariaLabel = '选择模型',
  selectedServiceTier = null,
  onSelectServiceTier,
  selectedReasoningSummary = null,
  onSelectReasoningSummary,
  onSelect,
  onRefresh,
  onClose
}) => {
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlightedIdx, setHighlightedIdx] = useState(0)
  const [activeSubmenuKey, setActiveSubmenuKey] = useState<string | null>(null)
  const [submenuCoords, setSubmenuCoords] = useState<SubmenuCoords | null>(null)
  const [inlineExpandedKey, setInlineExpandedKey] = useState<string | null>(null)
  const [isNarrowViewport, setIsNarrowViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 560
  )

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const closeSubmenuTimerRef = useRef<number | null>(null)
  const composingRef = useRef(false)

  const groups = useMemo(
    () => buildModelPickerGroups(selectedModelId, models, engine, query),
    [selectedModelId, models, engine, query]
  )

  const hasDiscoveredModels = models.length > 0
  const engineName =
    engine === 'agy' ? 'Antigravity' : engine === 'codex' ? 'Codex' : 'WorkBuddy'
  const { tiers: availableServiceTiers, defaultServiceTier } = useMemo(
    () => (engine === 'codex' ? resolveModelServiceTiers(selectedModelId, models) : { tiers: [] }),
    [engine, selectedModelId, models]
  )
  const showServiceTierSection =
    engine === 'codex' && Boolean(onSelectServiceTier) && availableServiceTiers.length > 0
  const showReasoningSummarySection = engine === 'codex' && Boolean(onSelectReasoningSummary)
  const activeTierObj = useMemo(
    () => availableServiceTiers.find((t) => t.id === selectedServiceTier) ?? null,
    [availableServiceTiers, selectedServiceTier]
  )
  const activeTierHighCost = isHighCostServiceTier(
    selectedServiceTier,
    activeTierObj?.name
  )

  useEffect(() => {
    const onResize = () => {
      setIsNarrowViewport(window.innerWidth < 560)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    const selectedIdx = groups.findIndex((g) => g.selected)
    setHighlightedIdx(selectedIdx >= 0 ? selectedIdx : 0)
  }, [groups])

  useEffect(() => {
    if (searchOpen) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus())
    }
  }, [searchOpen])

  useEffect(() => {
    return () => {
      if (closeSubmenuTimerRef.current !== null) {
        window.clearTimeout(closeSubmenuTimerRef.current)
      }
    }
  }, [])

  const cancelSubmenuClose = useCallback(() => {
    if (closeSubmenuTimerRef.current !== null) {
      window.clearTimeout(closeSubmenuTimerRef.current)
      closeSubmenuTimerRef.current = null
    }
  }, [])

  const scheduleSubmenuClose = useCallback(() => {
    cancelSubmenuClose()
    closeSubmenuTimerRef.current = window.setTimeout(() => {
      setActiveSubmenuKey(null)
      setSubmenuCoords(null)
    }, 130)
  }, [cancelSubmenuClose])

  const openSubmenuForGroup = useCallback(
    (group: ModelPickerGroup) => {
      if (group.variants.length <= 1) {
        setActiveSubmenuKey(null)
        setSubmenuCoords(null)
        return
      }
      cancelSubmenuClose()
      if (isNarrowViewport) {
        setInlineExpandedKey(group.key)
        return
      }
      const popoverEl = popoverRef.current
      const rowEl = rowRefs.current[group.key]
      if (!popoverEl || !rowEl) return
      const popoverRect = popoverEl.getBoundingClientRect()
      const rowRect = rowEl.getBoundingClientRect()
      const submenuWidth = 186
      const estimatedHeight = Math.min(280, group.variants.length * 36 + 44)
      const fitsRight = popoverRect.right + submenuWidth <= window.innerWidth - 8
      const left = fitsRight
        ? popoverRect.right - 1
        : Math.max(8, popoverRect.left - submenuWidth + 1)
      const top = Math.max(
        12,
        Math.min(rowRect.top - 8, window.innerHeight - estimatedHeight - 12)
      )
      setActiveSubmenuKey(group.key)
      setSubmenuCoords({
        top,
        left,
        placement: fitsRight ? 'right' : 'left'
      })
    },
    [cancelSubmenuClose, isNarrowViewport]
  )

  const handleSelectModel = useCallback(
    (modelId: string | null) => {
      cancelSubmenuClose()
      setActiveSubmenuKey(null)
      setSubmenuCoords(null)
      onSelect(modelId)
    },
    [cancelSubmenuClose, onSelect]
  )

  const activeSubmenuGroup = useMemo(
    () => (activeSubmenuKey ? groups.find((g) => g.key === activeSubmenuKey) ?? null : null),
    [activeSubmenuKey, groups]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
      if (e.key === 'ArrowDown' && groups.length > 0) {
        e.preventDefault()
        setHighlightedIdx((idx) => (idx + 1) % groups.length)
      } else if (e.key === 'ArrowUp' && groups.length > 0) {
        e.preventDefault()
        setHighlightedIdx((idx) => (idx - 1 + groups.length) % groups.length)
      } else if (e.key === 'ArrowRight') {
        const target = groups[highlightedIdx]
        if (target && target.variants.length > 1) {
          e.preventDefault()
          openSubmenuForGroup(target)
        }
      } else if (e.key === 'ArrowLeft') {
        if (activeSubmenuKey || inlineExpandedKey) {
          e.preventDefault()
          setActiveSubmenuKey(null)
          setSubmenuCoords(null)
          setInlineExpandedKey(null)
        }
      } else if (e.key === 'Enter') {
        const targetEl = e.target as HTMLElement | null
        const inAuxControl = Boolean(
          targetEl?.closest(
            '[data-model-picker-submenu="true"], .model-picker-inline-variants, .model-picker-header, .model-picker-codex-prefs, .model-picker-empty-footer, button'
          )
        )
        const inMainSearchOrRow =
          targetEl === searchInputRef.current ||
          targetEl === popoverRef.current ||
          Boolean(targetEl?.closest('.model-picker-row'))
        if (inAuxControl || !inMainSearchOrRow) return
        const target = groups[highlightedIdx] ?? groups[0]
        if (target) {
          e.preventDefault()
          handleSelectModel(target.directSelectId)
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (activeSubmenuKey || inlineExpandedKey) {
          setActiveSubmenuKey(null)
          setSubmenuCoords(null)
          setInlineExpandedKey(null)
        } else {
          onClose?.()
        }
      }
    },
    [
      groups,
      highlightedIdx,
      activeSubmenuKey,
      inlineExpandedKey,
      openSubmenuForGroup,
      handleSelectModel,
      onClose
    ]
  )

  return (
    <div
      ref={popoverRef}
      className="composer-picker-popover composer-model-popover model-picker-menu"
      role="dialog"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
    >
      {/* Crisp Antigravity-style Header */}
      <div className="model-picker-header">
        <span className="model-picker-title">Model</span>
        <div className="model-picker-header-actions">
          {onRefresh && (
            <button
              type="button"
              className="model-picker-header-btn"
              title={`从 ${engineName} CLI 刷新模型列表`}
              aria-label="刷新模型列表"
              disabled={loading}
              onClick={(e) => {
                e.stopPropagation()
                onRefresh()
              }}
            >
              <RefreshCw size={12} className={loading ? 'spin' : undefined} />
            </button>
          )}
          <button
            type="button"
            className={`model-picker-header-btn${searchOpen || query ? ' active' : ''}`}
            title="搜索或输入自定义模型 ID"
            aria-label="搜索或输入自定义模型 ID"
            onClick={(e) => {
              e.stopPropagation()
              setSearchOpen((prev) => {
                if (prev) setQuery('')
                return !prev
              })
            }}
          >
            {searchOpen ? <X size={12} /> : <Search size={12} />}
          </button>
        </div>
      </div>

      {/* Collapsible Search / Custom Model ID Bar */}
      {searchOpen && (
        <div className="composer-picker-search model-picker-search">
          <Search size={12} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`筛选或输入 ${engine.toUpperCase()} 模型 ID…`}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
          />
          {query && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              title="清空"
              onClick={() => setQuery('')}
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}

      {/* Loading Indicator when discovering models for the first time */}
      {loading && !hasDiscoveredModels && (
        <div className="model-picker-loading" role="status">
          <Loader2 size={13} className="spin" />
          <span>正在获取 {engineName} 可用模型…</span>
        </div>
      )}

      {/* Grouped Model Family List */}
      <div
        className="model-picker-list"
        role="listbox"
        aria-label={ariaLabel}
        onScroll={() => {
          if (activeSubmenuKey) {
            setActiveSubmenuKey(null)
            setSubmenuCoords(null)
          }
        }}
      >
        {groups.map((group, idx) => {
          const hasSubmenu = group.variants.length > 1
          const isSubmenuOpen =
            activeSubmenuKey === group.key || inlineExpandedKey === group.key
          const prevGroup = idx > 0 ? groups[idx - 1] : null
          const showDividerBefore =
            group.kind === 'default' && prevGroup !== null && prevGroup.kind !== 'default'

          return (
            <React.Fragment key={group.key}>
              {showDividerBefore && <div className="model-picker-divider" role="separator" />}
              <div
                ref={(el) => {
                  rowRefs.current[group.key] = el
                }}
                className={`model-picker-row-wrap${isSubmenuOpen ? ' submenu-open' : ''}`}
                onMouseEnter={() => {
                  setHighlightedIdx(idx)
                  if (hasSubmenu && !isNarrowViewport) {
                    openSubmenuForGroup(group)
                  } else if (!isNarrowViewport) {
                    cancelSubmenuClose()
                    setActiveSubmenuKey(null)
                    setSubmenuCoords(null)
                  }
                }}
                onMouseLeave={() => {
                  if (hasSubmenu && !isNarrowViewport) {
                    scheduleSubmenuClose()
                  }
                }}
              >
                <div
                  role="option"
                  aria-selected={group.selected}
                  aria-haspopup={hasSubmenu ? 'menu' : undefined}
                  aria-expanded={hasSubmenu ? isSubmenuOpen : undefined}
                  tabIndex={0}
                  className={`model-picker-row${group.selected ? ' is-selected' : ''}${
                    idx === highlightedIdx ? ' is-highlighted' : ''
                  }${group.kind === 'default' ? ' is-default-row' : ''}`}
                  title={group.description || group.directSelectId || undefined}
                  onClick={() => {
                    if (hasSubmenu && isNarrowViewport) {
                      setInlineExpandedKey((prev) => (prev === group.key ? null : group.key))
                      return
                    }
                    handleSelectModel(group.directSelectId)
                  }}
                >
                  <span className="model-picker-row-icon">
                    <ModelBrandIcon brand={group.brand} size={15} />
                  </span>
                  <span className="model-picker-row-label">
                    <span className="model-picker-row-name">{group.primary}</span>
                    {group.displayedTier && (
                      <span className="model-picker-row-tier">{group.displayedTier}</span>
                    )}
                  </span>
                  <span className="model-picker-row-right">
                    {hasSubmenu ? (
                      <button
                        type="button"
                        className="model-picker-chevron-btn"
                        aria-label={`选择 ${group.primary} 档位`}
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (isNarrowViewport) {
                            setInlineExpandedKey((prev) =>
                              prev === group.key ? null : group.key
                            )
                          } else if (activeSubmenuKey === group.key) {
                            setActiveSubmenuKey(null)
                            setSubmenuCoords(null)
                          } else {
                            openSubmenuForGroup(group)
                          }
                        }}
                      >
                        <ChevronRight
                          size={13}
                          className={`model-picker-chevron${isSubmenuOpen ? ' open' : ''}`}
                        />
                      </button>
                    ) : group.selected ? (
                      <Check size={13} className="composer-picker-check" aria-hidden="true" />
                    ) : null}
                  </span>
                </div>

                {/* Inline Variant List Fallback for Narrow / Mobile Viewports */}
                {hasSubmenu && isNarrowViewport && inlineExpandedKey === group.key && (
                  <div className="model-picker-inline-variants" role="menu">
                    {group.variants.map((variant) => (
                      <button
                        key={variant.id ?? 'default'}
                        type="button"
                        role="menuitemradio"
                        aria-checked={variant.selected}
                        className={`model-picker-variant-item${
                          variant.selected ? ' is-selected' : ''
                        }`}
                        onClick={(e) => {
                          e.stopPropagation()
                          handleSelectModel(variant.id)
                        }}
                      >
                        <span className="model-picker-variant-label">{variant.tierLabel}</span>
                        {variant.isRecommended && !variant.selected && (
                          <span className="model-picker-variant-tag">推荐</span>
                        )}
                        {variant.selected && (
                          <Check size={12} className="composer-picker-check" aria-hidden="true" />
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </React.Fragment>
          )
        })}
      </div>

      {/* Codex Service Tiers (Fast / Ultrafast) & Reasoning Summary Controls */}
      {(showServiceTierSection || showReasoningSummarySection) && (
        <div className="model-picker-codex-prefs" aria-label="Codex 会话级速度与思考摘要设置">
          {showServiceTierSection && onSelectServiceTier && (
            <div className="model-picker-pref-block">
              <div className="model-picker-pref-head">
                <span className="model-picker-pref-title">
                  <Zap size={11} aria-hidden="true" />
                  <span>速度档位</span>
                </span>
                {activeTierHighCost && (
                  <span className="model-picker-pref-warn-badge">高消耗</span>
                )}
              </div>
              <div className="model-picker-pref-chips" role="radiogroup" aria-label="Codex 速度档位">
                <button
                  type="button"
                  role="radio"
                  aria-checked={!selectedServiceTier}
                  className={`model-picker-pref-chip${!selectedServiceTier ? ' is-active' : ''}`}
                  title={
                    defaultServiceTier
                      ? `跟随模型默认速度档（${defaultServiceTier}）`
                      : '跟随模型默认速度档'
                  }
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelectServiceTier(null)
                  }}
                >
                  默认
                </button>
                {availableServiceTiers.map((tier) => {
                  const selected = selectedServiceTier === tier.id
                  const highCost = isHighCostServiceTier(tier.id, tier.name)
                  return (
                    <button
                      key={tier.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`model-picker-pref-chip${selected ? ' is-active' : ''}${
                        highCost ? ' is-high-cost' : ''
                      }`}
                      title={
                        [
                          tier.description || tier.name,
                          highCost ? '提示：高速档位会加快额度/Token 消耗' : ''
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      }
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectServiceTier(tier.id)
                      }}
                    >
                      <span>{tier.name}</span>
                      {highCost && (
                        <Zap size={10} className="model-picker-pref-chip-zap" aria-hidden="true" />
                      )}
                    </button>
                  )
                })}
              </div>
              {activeTierHighCost && (
                <div className="model-picker-pref-hint is-warn">
                  高速档位响应更快，但会显著加速配额与消费消耗。
                </div>
              )}
            </div>
          )}

          {showReasoningSummarySection && onSelectReasoningSummary && (
            <div className="model-picker-pref-block">
              <div className="model-picker-pref-head">
                <span className="model-picker-pref-title">思考摘要</span>
                <span className="model-picker-pref-meta">
                  {selectedReasoningSummary === 'none'
                    ? '已关闭'
                    : selectedReasoningSummary
                      ? selectedReasoningSummary
                      : '不覆写'}
                </span>
              </div>
              <div className="model-picker-pref-chips" role="radiogroup" aria-label="Codex 思考摘要档位">
                {CODEX_REASONING_SUMMARY_OPTIONS.map((opt) => {
                  const selected = (selectedReasoningSummary ?? null) === opt.value
                  return (
                    <button
                      key={opt.value ?? 'default'}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`model-picker-pref-chip${selected ? ' is-active' : ''}`}
                      title={opt.description}
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelectReasoningSummary(opt.value)
                      }}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
              <div className="model-picker-pref-hint">
                默认不覆写以兼容自定义 Provider；若接口不支持 summary 可切换「关闭」。
              </div>
            </div>
          )}
        </div>
      )}

      {/* Empty Discovery Fallback Footer */}
      {!loading && !hasDiscoveredModels && !query && (
        <div className="model-picker-empty-footer">
          <span>暂未获取到 {engineName} 模型列表</span>
          <div className="model-picker-empty-actions">
            {onRefresh && (
              <button
                type="button"
                className="model-picker-link-btn"
                onClick={() => onRefresh()}
              >
                重试获取
              </button>
            )}
            <button
              type="button"
              className="model-picker-link-btn"
              onClick={() => setSearchOpen(true)}
            >
              自定义 ID
            </button>
          </div>
        </div>
      )}

      {/* Desktop Floating Tier Submenu (Portaled to document.body so backdrop-filter, container-type & pane overflow never clip or offset it) */}
      {!isNarrowViewport &&
        activeSubmenuGroup &&
        submenuCoords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-model-picker-submenu="true"
            className={`model-picker-submenu placement-${submenuCoords.placement}`}
            style={{ top: submenuCoords.top, left: submenuCoords.left }}
            role="menu"
            aria-label={`${activeSubmenuGroup.primary} 档位选择`}
            onMouseEnter={cancelSubmenuClose}
            onMouseLeave={scheduleSubmenuClose}
          >
            <div className="model-picker-submenu-header">
              <span className="model-picker-submenu-title">
                {activeSubmenuGroup.isEffortSubmenu
                  ? 'Thinking effort'
                  : activeSubmenuGroup.primary}
              </span>
            </div>
            <div className="model-picker-submenu-list">
              {activeSubmenuGroup.variants.map((variant) => (
                <button
                  key={variant.id ?? 'default'}
                  type="button"
                  role="menuitemradio"
                  aria-checked={variant.selected}
                  className={`model-picker-variant-item${variant.selected ? ' is-selected' : ''}`}
                  title={variant.rawId ?? undefined}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleSelectModel(variant.id)
                  }}
                >
                  <span className="model-picker-variant-label">{variant.tierLabel}</span>
                  <span className="model-picker-variant-right">
                    {variant.selected && (
                      <Check size={14} className="model-picker-variant-check" aria-hidden="true" />
                    )}
                  </span>
                </button>
              ))}
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
