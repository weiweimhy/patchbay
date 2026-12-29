import React, { memo } from 'react'
import { Bot, Code2, FileSearch, GitBranch, Sparkles } from 'lucide-react'
import type { EngineId } from '@shared/events'

export const STARTER_PROMPTS = [
  {
    icon: FileSearch,
    title: '梳理项目架构',
    desc: '快速了解目录结构、核心入口与关键数据流',
    prompt: '请帮我梳理当前项目的目录结构、核心模块职责和主要入口文件，用简明列表说明。'
  },
  {
    icon: GitBranch,
    title: '审查未提交改动',
    desc: '检查工作区 diff 的潜在 bug、边界风险与改进点',
    prompt: '请检查当前工作区的未提交改动，按风险级别指出潜在问题、边界遗漏和改进建议。'
  },
  {
    icon: Code2,
    title: '定位并修复问题',
    desc: '结合日志或报错追踪根因并给出最小修改方案',
    prompt: '帮我定位一个问题：'
  },
  {
    icon: Sparkles,
    title: '补充关键单元测试',
    desc: '针对核心边界逻辑补齐高价值自动化测试',
    prompt: '请查看当前项目核心模块并识别最值得补齐的边界单元测试场景。'
  }
] as const

export interface ChatEmptyStateProps {
  engine: EngineId
  projectName: string | null
  onSelectStarterPrompt: (prompt: string) => void
}

export const ChatEmptyState: React.FC<ChatEmptyStateProps> = memo(
  ({ engine, projectName, onSelectStarterPrompt }) => {
    return (
      <div className="chat-empty-scroll">
        <div className="chat-empty-state" style={{ paddingTop: 40 }}>
          <div className="chat-empty-hero">
            <div className="chat-empty-icon">
              <Bot size={22} strokeWidth={1.8} />
            </div>
            <h2>
              {engine === 'agy'
                ? 'Antigravity 已就绪'
                : engine === 'codex'
                  ? 'Codex 已就绪'
                  : 'WorkBuddy 已就绪'}
            </h2>
            <p>
              {projectName ? `当前工作区：${projectName}` : '准备就绪'} · 输入 <code>@</code>{' '}
              可模糊引用文件，输入 <code>/</code> 可调用快捷命令。
            </p>
          </div>
          <div className="starter-grid">
            {STARTER_PROMPTS.map((item) => {
              const Icon = item.icon
              return (
                <button
                  key={item.title}
                  type="button"
                  className="starter-card"
                  onClick={() => onSelectStarterPrompt(item.prompt)}
                >
                  <span className="starter-card-title">
                    <Icon size={13} style={{ color: 'var(--tone-info-text)' }} />
                    {item.title}
                  </span>
                  <span className="starter-card-desc">{item.desc}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>
    )
  }
)
ChatEmptyState.displayName = 'ChatEmptyState'
