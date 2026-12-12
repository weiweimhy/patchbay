import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/10-modals-settings.css'
import '../styles/11-plugins-usage-remote.css'
import {
  BarChart3,
  Bot,
  FileText,
  Gauge,
  HardDrive,
  Keyboard,
  Moon,
  Palette,
  Radio,
  Search,
  SlidersHorizontal,
  Sun,
  Terminal,
  X
} from 'lucide-react'
import { useRemoteCapabilities } from '../stores/remoteHostStore'
import { useWorkspaceStore, type SettingsTabId } from '../stores/workspaceStore'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  getSettingsSectionClassName,
  resolveSettingsSearchSectionState,
  searchSettingsCatalog,
  shouldFocusSettingsSearchShortcut,
  toggleEffectiveColorMode,
  type SettingsSearchEntry
} from '../utils/settingsHelpers'
import { LazyViewFallback } from './LazyViewFallback'
import { ModalShell } from './ModalShell'
import { GeneralSettingsTab } from './settings/GeneralSettingsTab'
import { SettingsDraftProvider, useSettingsDraft } from './settings/SettingsDraftContext'
import { SettingsFooter } from './settings/SettingsFooter'
const PromptTemplatesSettingsSection = lazy(() => import('./PromptTemplatesSettingsSection').then((m) => ({ default: m.PromptTemplatesSettingsSection })))
const RemoteGatewaySettings = lazy(() => import('./RemoteGatewaySettings').then((m) => ({ default: m.RemoteGatewaySettings })))
const UsageAnalyticsContent = lazy(() => import('./UsageReportModal').then((m) => ({ default: m.UsageAnalyticsContent })))
const AgentSettingsTab = lazy(() => import('./settings/AgentSettingsTab').then((m) => ({ default: m.AgentSettingsTab })))
const CacheBackupSettingsTab = lazy(() => import('./settings/CacheBackupSettingsTab').then((m) => ({ default: m.CacheBackupSettingsTab })))
const ContextSettingsTab = lazy(() => import('./settings/ContextSettingsTab').then((m) => ({ default: m.ContextSettingsTab })))
const ShortcutsSettingsTab = lazy(() => import('./settings/ShortcutsSettingsTab').then((m) => ({ default: m.ShortcutsSettingsTab })))
const WorkbenchSettingsTab = lazy(() => import('./settings/WorkbenchSettingsTab').then((m) => ({ default: m.WorkbenchSettingsTab })))

const SETTINGS_NAV: Array<{
  id: SettingsTabId
  label: string
  hint: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
}> = [
  { id: 'general', label: '常规与外观', hint: '主题 · 字号 · 通知 · 对话', icon: Palette },
  { id: 'shortcuts', label: '快捷键', hint: '全局 · 面板 · 标签 · Diff · 终端', icon: Keyboard },
  { id: 'prompts', label: '快捷提示词', hint: '全局 /短词 展开常用提示词', icon: FileText },
  { id: 'agent', label: 'Agent 与安全', hint: '默认引擎 · 看门狗 · 审批白名单', icon: Bot },
  { id: 'workbench', label: '审阅与终端', hint: 'Diff · Shell · 外部 IDE · CLI', icon: Terminal },
  { id: 'context', label: '上下文与压缩', hint: '双阈值自动压缩策略', icon: Gauge },
  { id: 'usage', label: '全局用量与配额', hint: '跨项目账本与配额窗口', icon: BarChart3 },
  { id: 'cache', label: '缓存与备份', hint: '私有目录 · TTL · 数据备份', icon: HardDrive },
  { id: 'remote', label: '远程访问', hint: '本地安全网关与隧道', icon: Radio }
]

interface ScrollSectionRequest {
  sectionId: string
  nonce: number
}

interface SettingsModalShellProps {
  searchQuery: string
  setSearchQuery: React.Dispatch<React.SetStateAction<string>>
  highlightedSectionId: string | null
  setHighlightedSectionId: React.Dispatch<React.SetStateAction<string | null>>
  searchResults: SettingsSearchEntry[]
  searchSectionState: ReturnType<typeof resolveSettingsSearchSectionState>
  scrollRequest: ScrollSectionRequest | null
  clearScrollRequest: () => void
}

const SettingsModalShell: React.FC<SettingsModalShellProps> = ({
  searchQuery,
  setSearchQuery,
  highlightedSectionId,
  setHighlightedSectionId,
  searchResults,
  searchSectionState,
  scrollRequest,
  clearScrollRequest
}) => {
  const {
    settings,
    settingsOpen,
    settingsTab,
    draft,
    setDraftField,
    setPromptTemplates,
    systemPrefersLight,
    effectiveDraftColorMode,
    dirtyTabs,
    hasAnyDirty,
    setRemoteGatewayDirty,
    setPromptEditorDirty,
    registerPromptEditorFlush,
    recordingShortcutId,
    saving,
    sectionClass,
    requestJumpToSection,
    handleRequestClose,
    handleSelectTab
  } = useSettingsDraft()

  const caps = useRemoteCapabilities()
  const isReadOnlyRemote = !caps.canModifyHostSettings
  const activeNavRef = useRef<HTMLButtonElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
      }
    }
  }, [])

  // Scroll to target section after jumping from Settings Search or cross-tab section link
  useEffect(() => {
    if (!settingsOpen || !scrollRequest) return
    const targetId = scrollRequest.sectionId
    clearScrollRequest()
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current)
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const container = scrollContainerRef.current
      if (!container) return
      const el = container.querySelector<HTMLElement>(`[data-settings-section="${targetId}"]`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        setHighlightedSectionId(targetId)
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = setTimeout(() => {
          highlightTimerRef.current = null
          setHighlightedSectionId(null)
        }, 1600)
      }
    })
  }, [settingsOpen, settingsTab, scrollRequest, clearScrollRequest, setHighlightedSectionId])

  // Register non-empty settings search on LIFO modalEscapeStack so Esc clears search before closing modal
  const hasSearchQuery = searchQuery.length > 0
  useEffect(() => {
    if (!settingsOpen || !hasSearchQuery) return
    return pushModalEscape(() => {
      setSearchQuery('')
      setHighlightedSectionId(null)
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus()
      })
    })
  }, [settingsOpen, hasSearchQuery, setSearchQuery, setHighlightedSectionId])

  // Capture-phase Ctrl+F / Cmd+F inside open SettingsModal focuses and selects the settings search input
  useEffect(() => {
    if (!settingsOpen) return
    const onFindKeyDown = (e: KeyboardEvent) => {
      const hasNestedDialog =
        Boolean(document.querySelector('.modal-backdrop--confirm')) ||
        document.querySelectorAll('.modal-backdrop').length > 1
      if (
        !shouldFocusSettingsSearchShortcut(
          {
            key: e.key,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            isComposing: e.isComposing,
            keyCode: e.keyCode,
            defaultPrevented: e.defaultPrevented
          },
          {
            settingsOpen,
            isRecordingShortcut: Boolean(recordingShortcutId),
            hasNestedDialog
          }
        )
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const input = searchInputRef.current
      if (input) {
        input.focus()
        input.select()
      }
    }
    window.addEventListener('keydown', onFindKeyDown, true)
    return () => window.removeEventListener('keydown', onFindKeyDown, true)
  }, [settingsOpen, recordingShortcutId])

  if (!settingsOpen || !settings) return null

  const handleJumpSearchResult = async (entry: SettingsSearchEntry) => {
    await requestJumpToSection(entry.tab, entry.sectionId)
  }

  return (
    <ModalShell
      open={settingsOpen}
      onClose={() => void handleRequestClose()}
      busy={saving}
      ariaLabel="Patchbay 设置中心"
      cardClassName="settings-modal-card"
      initialFocusRef={activeNavRef}
    >
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SlidersHorizontal size={14} style={{ color: 'var(--accent)' }} />
          <strong>设置中心</strong>
          {hasAnyDirty && <span className="badge settings-dirty-badge">未保存</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {!isReadOnlyRemote && (
            <button
              type="button"
              className="icon-btn"
              title={
                effectiveDraftColorMode === 'light'
                  ? '预览深色模式（点击底部「保存设置」持久化）'
                  : '预览亮色模式（点击底部「保存设置」持久化）'
              }
              aria-label={
                effectiveDraftColorMode === 'light' ? '切换预览深色模式' : '切换预览亮色模式'
              }
              onClick={() =>
                setDraftField(
                  'colorMode',
                  toggleEffectiveColorMode(draft.colorMode, systemPrefersLight)
                )
              }
            >
              {effectiveDraftColorMode === 'light' ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="关闭设置 (Esc)"
            aria-label="关闭设置中心"
            onClick={() => void handleRequestClose()}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="settings-shell">
        {/* Left Navigation Rail with Instant Search */}
        <nav className="settings-nav" aria-label="设置分类">
          <div className="settings-search-box">
            <Search size={13} className="settings-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              aria-label="搜索设置项"
              placeholder="搜索设置… 如 字体 / Cursor / 审批"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && searchResults.length > 0) {
                  e.preventDefault()
                  void handleJumpSearchResult(searchResults[0])
                }
              }}
            />
            {searchQuery ? (
              <button
                type="button"
                className="icon-btn settings-search-clear"
                title="清空搜索 (Esc)"
                aria-label="清空搜索"
                onClick={() => {
                  setSearchQuery('')
                  setHighlightedSectionId(null)
                  searchInputRef.current?.focus()
                }}
              >
                <X size={11} />
              </button>
            ) : (
              <kbd className="settings-search-kbd" aria-hidden="true">
                Ctrl+F
              </kbd>
            )}
          </div>

          {searchQuery.trim() ? (
            <div className="settings-search-results" role="list" aria-label="设置搜索结果">
              {searchResults.length === 0 ? (
                <div className="settings-search-empty">未找到匹配的设置项</div>
              ) : (
                searchResults.map((entry) => {
                  const isCurrentSection =
                    entry.tab === settingsTab &&
                    (highlightedSectionId === entry.sectionId ||
                      searchSectionState.matchedSectionIdsInActiveTab.has(entry.sectionId))
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="listitem"
                      className={`settings-search-hit${isCurrentSection ? ' is-active' : ''}`}
                      onClick={() => void handleJumpSearchResult(entry)}
                    >
                      <div className="settings-search-hit-head">
                        <span className="settings-search-hit-title">{entry.title}</span>
                        <span className="badge">{entry.tabLabel}</span>
                      </div>
                      <span className="settings-search-hit-desc">{entry.description}</span>
                    </button>
                  )
                })
              )}
            </div>
          ) : (
            SETTINGS_NAV.map((item) => {
              const Icon = item.icon
              const isActive = settingsTab === item.id
              const isTabDirty = dirtyTabs.has(item.id)
              return (
                <button
                  key={item.id}
                  ref={isActive ? activeNavRef : undefined}
                  type="button"
                  className={`settings-nav-item ${isActive ? 'active' : ''}`}
                  onClick={() => void handleSelectTab(item.id)}
                >
                  <Icon size={15} strokeWidth={1.8} />
                  <span className="settings-nav-copy">
                    <span className="settings-nav-label-row">
                      <span className="settings-nav-label">{item.label}</span>
                      {isTabDirty && (
                        <span
                          className="settings-nav-dirty-dot"
                          title="该分类有未保存更改"
                          aria-label="未保存"
                        />
                      )}
                    </span>
                    <span className="settings-nav-hint">{item.hint}</span>
                  </span>
                </button>
              )
            })
          )}
        </nav>

        {/* Right Scrollable Content */}
        <div className="settings-content">
          <div
            className={`settings-content-scroll${
              searchSectionState.isFiltering && searchSectionState.hasMatchInActiveTab
                ? ' is-search-filtering'
                : ''
            }`}
            ref={scrollContainerRef}
          >
            {isReadOnlyRemote && (
              <div className="remote-host-banner info">
                <span>
                  {caps.hostSettingsReason ??
                    '当前处于远程连接模式：仅可只读查看主机设置，所有修改、路径浏览与缓存清理须在主机端执行。'}
                </span>
              </div>
            )}

            {searchSectionState.isFiltering && (
              <div className="settings-search-banner" role="status" aria-live="polite">
                <div className="settings-search-banner-head">
                  <span className="settings-search-banner-text">
                    <Search size={12} aria-hidden="true" />
                    {searchResults.length === 0 ? (
                      <>未找到匹配「{searchQuery.trim()}」的设置区块</>
                    ) : searchSectionState.hasMatchInActiveTab ? (
                      <>
                        已过滤高亮当前分类 {searchSectionState.matchedSectionIdsInActiveTab.size} 个匹配区块（全部共{' '}
                        {searchResults.length} 处）
                      </>
                    ) : (
                      <>
                        当前分类无匹配项，其他分类共命中 {searchResults.length} 处（按 Enter 或点击下方直达）
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    className="ghost settings-search-banner-clear"
                    onClick={() => {
                      setSearchQuery('')
                      setHighlightedSectionId(null)
                      searchInputRef.current?.focus()
                    }}
                  >
                    <X size={11} />
                    <span>清空筛选 (Esc)</span>
                  </button>
                </div>
                {searchSectionState.otherTabMatches.length > 0 && (
                  <div className="settings-search-banner-jumps">
                    {searchSectionState.otherTabMatches.map((entry) => (
                      <button
                        key={`jump:${entry.id}`}
                        type="button"
                        className="settings-search-jump-pill"
                        onClick={() => void handleJumpSearchResult(entry)}
                      >
                        <span>{entry.tabLabel}</span>
                        <span className="settings-search-jump-sep">·</span>
                        <span>{entry.title}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <Suspense fallback={<LazyViewFallback variant="pane" label="正在加载设置面板…" />}>
              {settingsTab === 'general' && <GeneralSettingsTab />}
              {settingsTab === 'shortcuts' && <ShortcutsSettingsTab />}
              {settingsTab === 'prompts' && (
                <PromptTemplatesSettingsSection
                  templates={draft.promptTemplates}
                  onChange={setPromptTemplates}
                  readOnly={isReadOnlyRemote}
                  sectionClassName={sectionClass('section-prompt-templates')}
                  onRegisterFlush={registerPromptEditorFlush}
                  onEditorDirtyChange={setPromptEditorDirty}
                />
              )}
              {settingsTab === 'agent' && <AgentSettingsTab />}
              {settingsTab === 'workbench' && <WorkbenchSettingsTab />}
              {settingsTab === 'context' && <ContextSettingsTab />}
              {settingsTab === 'usage' && (
                <div className={sectionClass('section-usage')} data-settings-section="section-usage">
                  <UsageAnalyticsContent active={settingsOpen} embedded />
                </div>
              )}
              {settingsTab === 'cache' && <CacheBackupSettingsTab />}
              {settingsTab === 'remote' && (
                <div className={sectionClass('section-remote')} data-settings-section="section-remote">
                  <RemoteGatewaySettings onDirtyChange={setRemoteGatewayDirty} />
                </div>
              )}
            </Suspense>
          </div>

          <SettingsFooter />
        </div>
      </div>
    </ModalShell>
  )
}

const SettingsModalContent: React.FC = () => {
  const settingsTab = useWorkspaceStore((s) => s.settingsTab)

  const [searchQuery, setSearchQuery] = useState('')
  const [highlightedSectionId, setHighlightedSectionId] = useState<string | null>(null)
  const [scrollRequest, setScrollRequest] = useState<ScrollSectionRequest | null>(null)

  const searchResults = useMemo(() => searchSettingsCatalog(searchQuery), [searchQuery])
  const searchSectionState = useMemo(
    () => resolveSettingsSearchSectionState(searchResults, settingsTab, searchQuery),
    [searchResults, settingsTab, searchQuery]
  )

  const sectionClass = useCallback(
    (sectionId: string) =>
      getSettingsSectionClassName(sectionId, highlightedSectionId, searchSectionState),
    [highlightedSectionId, searchSectionState]
  )

  const scheduleSectionScroll = useCallback((sectionId: string) => {
    setScrollRequest((prev) => ({ sectionId, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [])

  const clearScrollRequest = useCallback(() => {
    setScrollRequest(null)
  }, [])

  const resetSearch = useCallback(() => {
    setSearchQuery('')
    setHighlightedSectionId(null)
    setScrollRequest(null)
  }, [])

  return (
    <SettingsDraftProvider
      sectionClass={sectionClass}
      onScheduleSectionScroll={scheduleSectionScroll}
      onResetSearch={resetSearch}
    >
      <SettingsModalShell
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        highlightedSectionId={highlightedSectionId}
        setHighlightedSectionId={setHighlightedSectionId}
        searchResults={searchResults}
        searchSectionState={searchSectionState}
        scrollRequest={scrollRequest}
        clearScrollRequest={clearScrollRequest}
      />
    </SettingsDraftProvider>
  )
}

export const SettingsModal: React.FC = () => {
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen)
  if (!settingsOpen) return null
  return <SettingsModalContent />
}
