import React from 'react'
import {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Download,
  Eraser,
  FileCode2,
  FileText,
  Flame,
  Folder,
  GitBranch,
  GitFork,
  Hand,
  Loader2,
  MessageSquare,
  Minimize2,
  Pin,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Zap
} from 'lucide-react'
import type { EngineId } from '@shared/events'
import type {
  AtMentionItem,
  ComposerActiveToken,
  SlashPaletteItem
} from '../utils/composerCompletionHelpers'

function renderAtItemIcon(kind: AtMentionItem['kind']): React.ReactNode {
  switch (kind) {
    case 'vcs-all':
    case 'vcs-file':
      return <GitBranch size={13} />
    case 'open-file':
      return <FileCode2 size={13} />
    case 'session':
      return <MessageSquare size={13} />
    case 'rule':
      return <BookOpen size={13} />
    case 'folder':
      return <Folder size={13} />
    case 'skill':
      return <Sparkles size={13} />
    default:
      return <FileCode2 size={13} />
  }
}

function renderSlashItemIcon(item: SlashPaletteItem): React.ReactNode {
  if (item.sectionId === 'template') return <FileText size={13} />
  if (item.sectionId === 'skill') return <Sparkles size={13} />
  if (item.sectionId === 'workflow') return <GitFork size={13} />
  if (item.sectionId === 'engine') return <Terminal size={13} />
  switch (item.workbenchCommandId) {
    case 'compact':
      return <Minimize2 size={13} />
    case 'switch':
      return <ArrowLeftRight size={13} />
    case 'workflow':
      return <GitFork size={13} />
    case 'export':
      return <Download size={13} />
    case 'readonly':
      return <Shield size={13} />
    case 'approve':
      return <Hand size={13} />
    case 'auto':
      return <Zap size={13} />
    case 'turbo':
      return <Flame size={13} />
    case 'usage':
      return <BarChart3 size={13} />
    case 'diff':
      return <GitBranch size={13} />
    case 'model':
      return <SlidersHorizontal size={13} />
    case 'clear':
      return <Eraser size={13} />
    case 'settings':
      return <Settings size={13} />
    default:
      return <Plus size={13} />
  }
}

export interface ComposerCompletionPopupProps {
  activeToken: ComposerActiveToken
  engine: EngineId
  hasProject: boolean
  atItems: readonly AtMentionItem[]
  atLoading: boolean
  slashItems: readonly SlashPaletteItem[]
  catalogLoading?: boolean
  onRefreshCatalog?: () => void
  onManagePromptTemplates?: () => void
  selectedIndex: number
  onSelectIndex: (idx: number) => void
  onPickAtItem: (item: AtMentionItem) => void
  onPickSlashItem: (item: SlashPaletteItem) => void
  pinnedSkillName?: string | null
  onTogglePinSkill?: (item: SlashPaletteItem) => void
  itemRefs: React.MutableRefObject<Array<HTMLDivElement | null>>
}

export const ComposerCompletionPopup: React.FC<ComposerCompletionPopupProps> = ({
  activeToken,
  engine,
  hasProject,
  atItems,
  atLoading,
  slashItems,
  catalogLoading = false,
  onRefreshCatalog,
  onManagePromptTemplates,
  selectedIndex,
  onSelectIndex,
  onPickAtItem,
  onPickSlashItem,
  pinnedSkillName = null,
  onTogglePinSkill,
  itemRefs
}) => {
  if (activeToken.kind === '@') {
    let lastSection = ''
    return (
      <div className="composer-popup" role="listbox" aria-label="引用文件与上下文">
        <div className="composer-popup-header">
          <span className="composer-popup-header-title">
            引用上下文 ·{' '}
            {activeToken.query
              ? `匹配 "${activeToken.query}"`
              : '变更 / 已打开 / 对话 / 规则 / 文件与目录'}
            {atLoading && <Loader2 size={11} className="spin" style={{ marginLeft: 6 }} />}
          </span>
          <span>↑↓ 选择 · ↵/Tab 插入</span>
        </div>

        {!hasProject && atItems.length === 0 ? (
          <div className="composer-popup-empty">当前会话未绑定工作区项目</div>
        ) : atItems.length === 0 ? (
          atLoading ? (
            <div className="composer-popup-empty">
              <Loader2 size={12} className="spin" />
              <span>搜索项目文件与目录中…</span>
            </div>
          ) : (
            <div className="composer-popup-empty">
              {activeToken.query
                ? `无匹配 “${activeToken.query}” 的文件、目录或上下文`
                : '未找到可引用的项目文件'}
            </div>
          )
        ) : (
          atItems.map((item, idx) => {
            const showSection = item.sectionId !== lastSection
            lastSection = item.sectionId
            return (
              <React.Fragment key={item.id}>
                {showSection && (
                  <div className="composer-popup-section" role="presentation">
                    {item.sectionLabel}
                  </div>
                )}
                <div
                  ref={(el) => {
                    itemRefs.current[idx] = el
                  }}
                  role="option"
                  aria-selected={idx === selectedIndex}
                  className={`composer-popup-item${idx === selectedIndex ? ' selected' : ''}`}
                  onMouseEnter={() => onSelectIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    onPickAtItem(item)
                  }}
                >
                  <div className="composer-popup-item-main">
                    <span className={`composer-popup-accent-icon kind-${item.kind}`}>
                      {renderAtItemIcon(item.kind)}
                    </span>
                    <span className="composer-popup-item-title">{item.title}</span>
                    {item.subtitle && (
                      <span className="composer-popup-item-sub">{item.subtitle}</span>
                    )}
                  </div>
                  <div className="composer-popup-item-right">
                    {item.badge && (
                      <span className={`composer-popup-badge tone-${item.badgeTone ?? 'neutral'}`}>
                        {item.badge}
                      </span>
                    )}
                    <span className="composer-popup-kbd" aria-hidden={idx !== selectedIndex}>
                      ↵
                    </span>
                  </div>
                </div>
              </React.Fragment>
            )
          })
        )}
      </div>
    )
  }

  // '/' slash command palette or '$' skill palette
  const isSkillMode = activeToken.kind === '$'
  const engineLabel =
    engine === 'agy' ? 'Antigravity' : engine === 'codex' ? 'Codex' : 'WorkBuddy'
  let lastSection = ''

  return (
    <div
      className="composer-popup"
      role="listbox"
      aria-label={isSkillMode ? '已安装技能列表' : '斜杠命令与技能'}
    >
      <div className="composer-popup-header">
        <span className="composer-popup-header-title">
          {isSkillMode
            ? `调用技能 (${engineLabel}) · 共 ${slashItems.length} 项`
            : `模板、命令与技能 (${engineLabel}) · 共 ${slashItems.length} 项`}
        </span>
        <div className="composer-popup-header-right">
          {!isSkillMode && onManagePromptTemplates && (
            <button
              type="button"
              className="composer-popup-manage-btn"
              title="配置全局快捷提示词模板（/短词自动填入）"
              onMouseDown={(e) => {
                e.preventDefault()
                onManagePromptTemplates()
              }}
            >
              <FileText size={11} />
              <span>管理模板</span>
            </button>
          )}
          {onRefreshCatalog && (
            <button
              type="button"
              className="composer-popup-refresh-btn"
              title="重新扫描本地 Skills 与工作流"
              disabled={catalogLoading}
              onMouseDown={(e) => {
                e.preventDefault()
                onRefreshCatalog()
              }}
            >
              <RefreshCw size={11} className={catalogLoading ? 'spin' : ''} />
            </button>
          )}
          <span>{onTogglePinSkill ? '↑↓ 选择 · ↵/Tab 应用 · 📌常驻' : '↑↓ 选择 · ↵/Tab 应用'}</span>
        </div>
      </div>

      {slashItems.length === 0 ? (
        <div className="composer-popup-empty">
          {isSkillMode
            ? activeToken.query
              ? `无匹配 “$${activeToken.query}” 的已安装技能`
              : '未在工作区或本机目录扫描到已安装技能'
            : `无匹配 “/${activeToken.query}” 的命令或技能`}
        </div>
      ) : (
        slashItems.map((item, idx) => {
          const showSection = item.sectionId !== lastSection
          lastSection = item.sectionId
          const isTemplate = item.sectionId === 'template'
          const showLabelPrefix =
            item.label &&
            item.label.toLowerCase() !== item.command.replace(/^[/|$]/, '').toLowerCase()
          return (
            <React.Fragment key={item.id}>
              {showSection && (
                <div className="composer-popup-section" role="presentation">
                  {item.sectionLabel}
                </div>
              )}
              <div
                ref={(el) => {
                  itemRefs.current[idx] = el
                }}
                role="option"
                aria-disabled={item.disabled || undefined}
                aria-selected={idx === selectedIndex && !item.disabled}
                className={`composer-popup-item${
                  idx === selectedIndex && !item.disabled ? ' selected' : ''
                }${item.disabled ? ' is-disabled' : ''}`}
                title={item.tooltip}
                onMouseEnter={() => {
                  if (!item.disabled) onSelectIndex(idx)
                }}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onPickSlashItem(item)
                }}
              >
                <div className="composer-popup-item-main">
                  <span className={`composer-popup-accent-icon section-${item.sectionId}`}>
                    {renderSlashItemIcon(item)}
                  </span>
                  {isTemplate ? (
                    <>
                      <span className="composer-popup-item-title is-template-title">
                        {item.label}
                      </span>
                      <span className="composer-popup-item-sub">{item.description}</span>
                    </>
                  ) : (
                    <>
                      <span className="composer-popup-item-title">{item.command}</span>
                      <span className="composer-popup-item-sub">
                        {showLabelPrefix ? `${item.label} — ${item.description}` : item.description}
                      </span>
                    </>
                  )}
                </div>
                <div className="composer-popup-item-right">
                  {isTemplate && (
                    <span className="composer-popup-template-trigger">{item.command}</span>
                  )}
                  {item.sectionId === 'skill' && onTogglePinSkill && (() => {
                    const bareName = item.command.replace(/^[/|$]+/, '')
                    const isPinned = Boolean(
                      pinnedSkillName && bareName.toLowerCase() === pinnedSkillName.toLowerCase()
                    )
                    return (
                      <button
                        type="button"
                        className={`composer-popup-pin-btn${isPinned ? ' is-pinned' : ''}`}
                        title={
                          isPinned
                            ? `解除常驻技能 ${item.command}`
                            : `将 ${item.command} 设为当前会话常驻模式（Always-on Skill）`
                        }
                        aria-label={
                          isPinned
                            ? `解除常驻技能 ${item.command}`
                            : `固定 ${item.command} 为当前会话常驻技能`
                        }
                        onMouseDown={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          onTogglePinSkill(item)
                        }}
                      >
                        <Pin size={10} />
                        <span>{isPinned ? '已常驻' : '常驻'}</span>
                      </button>
                    )
                  })()}
                  {item.badge && (
                    <span className={`composer-popup-badge tone-${item.badgeTone ?? 'neutral'}`}>
                      {item.badge}
                    </span>
                  )}
                  <span
                    className={`composer-popup-kbd${item.disabled ? ' disabled' : ''}`}
                    aria-hidden={idx !== selectedIndex || item.disabled}
                  >
                    ↵
                  </span>
                </div>
              </div>
            </React.Fragment>
          )
        })
      )}
    </div>
  )
}
