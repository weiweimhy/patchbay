import React from 'react'
import {
  Bot,
  BookOpen,
  Code2,
  Compass,
  Database,
  FileCode2,
  Globe,
  LayoutGrid,
  MessageSquare,
  Plug,
  Shield,
  Sparkles,
  Terminal,
  Wrench
} from 'lucide-react'
import type { GlobalPluginState } from '@shared/types'
import type { PluginRailIndicator } from '../../utils/pluginDockHelpers'

export interface IconPreset {
  key: string
  label: string
  render: (size: number) => React.ReactNode
}

export const ICON_PRESETS: IconPreset[] = [
  { key: 'plug', label: '插件', render: (s) => <Plug size={s} /> },
  { key: 'globe', label: '网页', render: (s) => <Globe size={s} /> },
  { key: 'terminal', label: '终端', render: (s) => <Terminal size={s} /> },
  { key: 'book', label: '文档', render: (s) => <BookOpen size={s} /> },
  { key: 'wrench', label: '工具', render: (s) => <Wrench size={s} /> },
  { key: 'bot', label: '助手', render: (s) => <Bot size={s} /> },
  { key: 'database', label: '数据', render: (s) => <Database size={s} /> },
  { key: 'code', label: '代码', render: (s) => <Code2 size={s} /> },
  { key: 'file', label: 'HTML', render: (s) => <FileCode2 size={s} /> },
  { key: 'sparkles', label: 'AI', render: (s) => <Sparkles size={s} /> },
  { key: 'layout', label: '看板', render: (s) => <LayoutGrid size={s} /> },
  { key: 'compass', label: '导航', render: (s) => <Compass size={s} /> },
  { key: 'message', label: '消息', render: (s) => <MessageSquare size={s} /> },
  { key: 'shield', label: '安全', render: (s) => <Shield size={s} /> }
]

export const ICON_PRESET_KEYS = ICON_PRESETS.map((p) => p.key)
const ICON_PRESET_MAP = new Map(ICON_PRESETS.map((p) => [p.key, p]))

export function renderPluginIcon(icon: string, size = 16): React.ReactNode {
  const key = (icon || 'plug').trim().toLowerCase()
  const preset = ICON_PRESET_MAP.get(key)
  if (preset) return preset.render(size)
  const label = icon.trim().slice(0, 2) || 'P'
  return <span className="plugin-custom-icon">{label}</span>
}

export function formatStatusLabel(status?: GlobalPluginState['status']): string {
  if (status === 'active') return '运行中'
  if (status === 'disabled') return '已禁用'
  return '已休眠'
}

export function formatIndicatorLabel(indicator: PluginRailIndicator): string {
  switch (indicator) {
    case 'loading':
      return '加载中'
    case 'error':
      return '加载异常'
    case 'active':
      return '运行中'
    case 'disabled':
      return '已禁用'
    default:
      return '已休眠'
  }
}
