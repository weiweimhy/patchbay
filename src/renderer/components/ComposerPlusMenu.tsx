import React, { useEffect, useMemo, useState } from 'react'
import {
  Archive,
  ArrowLeftRight,
  AtSign,
  Check,
  Download,
  FileText,
  GitBranch,
  ImagePlus,
  Loader2,
  Minimize2,
  Pin,
  Shield,
  Sparkles,
  Terminal
} from 'lucide-react'
import type { EngineId } from '@shared/events'

export interface ComposerPlusMenuProps {
  engine: EngineId
  hasProject: boolean
  vcsDirtyCount?: number
  isPlanMode: boolean
  onPickImages: () => void
  onTriggerAt: () => void
  onTriggerSlash: () => void
  onTriggerSkill: () => void
  onOpenTemplates?: () => void
  promptTemplateCount?: number
  onOpenPinnedSkills?: () => void
  pinnedSkillLabel?: string | null
  onStashDraft?: () => void
  canStashDraft?: boolean
  onInsertVcsChanges?: () => void
  onTogglePlanMode: () => void
  onCompactContext?: () => void
  compactDisabled?: boolean
  isCompacting?: boolean
  onOpenSwitchEngine?: () => void
  switchDisabled?: boolean
  onExportMarkdown?: () => void
  exportDisabled?: boolean
  onClose: () => void
}

interface PlusMenuAction {
  id: string
  group: 'context' | 'actions'
  icon: React.ReactNode
  label: string
  description: string
  hint?: string
  active?: boolean
  disabled?: boolean
  onSelect: () => void
}

export const ComposerPlusMenu: React.FC<ComposerPlusMenuProps> = ({
  engine,
  hasProject,
  vcsDirtyCount = 0,
  isPlanMode,
  onPickImages,
  onTriggerAt,
  onTriggerSlash,
  onTriggerSkill,
  onOpenTemplates,
  promptTemplateCount = 0,
  onOpenPinnedSkills,
  pinnedSkillLabel = null,
  onStashDraft,
  canStashDraft = false,
  onInsertVcsChanges,
  onTogglePlanMode,
  onCompactContext,
  compactDisabled = false,
  isCompacting = false,
  onOpenSwitchEngine,
  switchDisabled = false,
  onExportMarkdown,
  exportDisabled = false,
  onClose
}) => {
  const items = useMemo<PlusMenuAction[]>(() => {
    const list: PlusMenuAction[] = [
      {
        id: 'image',
        group: 'context',
        icon: <ImagePlus size={14} />,
        label: '添加图片 / 本地文件',
        description: '图片直传（≤20MB），非图片本地文件自动转为路径引用',
        hint: 'Ctrl+V',
        onSelect: () => {
          onClose()
          onPickImages()
        }
      },
      {
        id: 'at',
        group: 'context',
        icon: <AtSign size={14} />,
        label: '引用文件与上下文',
        description: hasProject
          ? '搜索文件、目录、变更文件、项目规则与技能'
          : '当前未绑定工作区项目',
        hint: '@',
        disabled: !hasProject,
        onSelect: () => {
          onClose()
          onTriggerAt()
        }
      },
      {
        id: 'slash',
        group: 'context',
        icon: <Terminal size={14} />,
        label: '斜杠命令与快捷操作',
        description: `搜索 ${
          engine === 'agy' ? 'Antigravity' : engine === 'codex' ? 'Codex' : 'WorkBuddy'
        } 原生命令、工作台指令与提示词`,
        hint: '/',
        onSelect: () => {
          onClose()
          onTriggerSlash()
        }
      },
      {
        id: 'skill',
        group: 'context',
        icon: <Sparkles size={14} />,
        label: '调用已安装技能 (Skills)',
        description:
          engine === 'codex'
            ? '插入 $skill 激活项目或全局 Codex 技能'
            : '插入 /skill 激活项目或全局 Antigravity 技能',
        hint: engine === 'codex' ? '$' : '/skill',
        onSelect: () => {
          onClose()
          onTriggerSkill()
        }
      }
    ]

    if (onOpenTemplates) {
      list.splice(2, 0, {
        id: 'templates',
        group: 'context',
        icon: <FileText size={14} />,
        label: '快捷提示词模板',
        description:
          promptTemplateCount > 0
            ? `按用途快速检索并插入模板（共 ${promptTemplateCount} 条）`
            : '打开提示词模板选择器或前往配置',
        hint: 'Ctrl+/',
        onSelect: () => {
          onOpenTemplates()
        }
      })
    }

    if (onOpenPinnedSkills) {
      list.push({
        id: 'pinned-skill',
        group: 'actions',
        icon: <Pin size={14} />,
        label: pinnedSkillLabel ? `常驻技能：${pinnedSkillLabel}` : '设置会话常驻技能',
        description: pinnedSkillLabel
          ? '点击切换或解除当前会话持久绑定的技能'
          : '为当前会话跨轮固定一个本地技能（严格服从权限锁）',
        active: Boolean(pinnedSkillLabel),
        onSelect: () => {
          onOpenPinnedSkills()
        }
      })
    }

    if (onStashDraft && canStashDraft) {
      list.push({
        id: 'stash-draft',
        group: 'actions',
        icon: <Archive size={14} />,
        label: '暂存当前草稿',
        description: '将当前输入框草稿与附件存入会话暂存箱，随时一键恢复',
        onSelect: () => {
          onClose()
          onStashDraft()
        }
      })
    }

    if (hasProject && vcsDirtyCount > 0 && onInsertVcsChanges) {
      list.push({
        id: 'vcs-changes',
        group: 'context',
        icon: <GitBranch size={14} />,
        label: '引用未提交变更',
        description: `将当前工作区 ${vcsDirtyCount} 个改动文件加入上下文`,
        hint: `${vcsDirtyCount} 个`,
        onSelect: () => {
          onClose()
          onInsertVcsChanges()
        }
      })
    }

    list.push({
      id: 'plan-mode',
      group: 'actions',
      icon: <Shield size={14} />,
      label: '规划 / 只读模式',
      description: isPlanMode
        ? '当前已锁定只读规划，点击恢复常规执行权限'
        : '锁定只读分析与规划，拦截文件写入与命令执行',
      active: isPlanMode,
      onSelect: () => {
        onClose()
        onTogglePlanMode()
      }
    })

    if (onCompactContext) {
      list.push({
        id: 'compact',
        group: 'actions',
        icon: isCompacting ? <Loader2 size={14} className="spin" /> : <Minimize2 size={14} />,
        label: isCompacting ? '正在压缩上下文…' : '压缩上下文',
        description: '生成 Checkpoint 摘要并释放模型上下文窗口',
        hint: '/compact',
        disabled: compactDisabled || isCompacting,
        onSelect: () => {
          onClose()
          onCompactContext()
        }
      })
    }

    if (onOpenSwitchEngine) {
      list.push({
        id: 'switch',
        group: 'actions',
        icon: <ArrowLeftRight size={14} />,
        label: '切换引擎续接',
        description: '生成交接包切换至其他引擎',
        hint: '/switch',
        disabled: switchDisabled,
        onSelect: () => {
          onClose()
          onOpenSwitchEngine()
        }
      })
    }

    if (onExportMarkdown) {
      list.push({
        id: 'export',
        group: 'actions',
        icon: <Download size={14} />,
        label: '导出 Markdown',
        description: exportDisabled ? '当前会话暂无可导出消息' : '导出干净 GFM 对话记录',
        hint: '/export',
        disabled: exportDisabled,
        onSelect: () => {
          onClose()
          onExportMarkdown()
        }
      })
    }

    return list
  }, [
    engine,
    hasProject,
    vcsDirtyCount,
    isPlanMode,
    onPickImages,
    onTriggerAt,
    onTriggerSlash,
    onTriggerSkill,
    onOpenTemplates,
    promptTemplateCount,
    onOpenPinnedSkills,
    pinnedSkillLabel,
    onStashDraft,
    canStashDraft,
    onInsertVcsChanges,
    onTogglePlanMode,
    onCompactContext,
    compactDisabled,
    isCompacting,
    onOpenSwitchEngine,
    switchDisabled,
    onExportMarkdown,
    exportDisabled,
    onClose
  ])

  const [highlightIdx, setHighlightIdx] = useState(() => items.findIndex((i) => !i.disabled))

  useEffect(() => {
    setHighlightIdx((prev) => {
      if (prev >= 0 && prev < items.length && !items[prev]?.disabled) {
        return prev
      }
      return items.findIndex((i) => !i.disabled)
    })
  }, [items])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const dir = e.key === 'ArrowDown' ? 1 : -1
        setHighlightIdx((prev) => {
          const len = items.length
          if (len === 0) return -1
          const start = prev < 0 || prev >= len ? (dir === 1 ? -1 : 0) : prev
          for (let step = 1; step <= len; step++) {
            const idx = (start + dir * step + len * 2) % len
            if (!items[idx]?.disabled) return idx
          }
          return -1
        })
      } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const targetItem = items[highlightIdx]
        if (targetItem && !targetItem.disabled) {
          e.preventDefault()
          targetItem.onSelect()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [items, highlightIdx])

  const contextItems = items.filter((i) => i.group === 'context')
  const actionItems = items.filter((i) => i.group === 'actions')

  const renderRow = (item: PlusMenuAction) => {
    const idx = items.indexOf(item)
    return (
      <button
        key={item.id}
        type="button"
        role="menuitem"
        disabled={item.disabled}
        className={`composer-plus-item${idx === highlightIdx ? ' is-highlighted' : ''}${
          item.active ? ' is-active' : ''
        }`}
        onMouseEnter={() => {
          if (!item.disabled) setHighlightIdx(idx)
        }}
        onClick={() => {
          if (!item.disabled) item.onSelect()
        }}
      >
        <span className="composer-plus-item-icon">{item.icon}</span>
        <span className="composer-plus-item-body">
          <span className="composer-plus-item-label">{item.label}</span>
          <span className="composer-plus-item-desc ellipsis">{item.description}</span>
        </span>
        {item.active ? (
          <span className="composer-plus-active-pill">
            <Check size={11} />
            <span>已开启</span>
          </span>
        ) : item.hint ? (
          <span className="composer-plus-hint">{item.hint}</span>
        ) : null}
      </button>
    )
  }

  return (
    <div
      className="composer-picker-popover composer-plus-popover"
      role="menu"
      aria-label="添加上下文与快捷操作"
    >
      <div className="composer-plus-group">
        <div className="composer-plus-group-title">添加上下文与指令</div>
        {contextItems.map(renderRow)}
      </div>
      {actionItems.length > 0 && (
        <>
          <div className="composer-plus-divider" role="separator" />
          <div className="composer-plus-group">
            <div className="composer-plus-group-title">快捷模式与会话操作</div>
            {actionItems.map(renderRow)}
          </div>
        </>
      )}
    </div>
  )
}
