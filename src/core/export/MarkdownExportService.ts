import type {
  ChatMessage,
  MarkdownExportOptions,
  MarkdownExportResult,
  Project,
  Session,
  SessionUsageSummary
} from '@shared/types'

const MAX_EXPORT_TOOL_OUTPUT_CHARS = 4000

function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 64)
  return cleaned || 'session'
}

/**
 * Computes a backtick fence strictly longer than the longest consecutive backtick
 * run in `content`, guaranteeing embedded fences never break GFM rendering.
 */
export function computeSafeFence(content: string, minLength = 3): string {
  let maxRun = 0
  const matches = content.match(/`+/g)
  if (matches) {
    for (const run of matches) {
      if (run.length > maxRun) maxRun = run.length
    }
  }
  return '`'.repeat(Math.max(minLength, maxRun + 1))
}

/**
 * Neutralizes literal closing `</details>` tags inside a `<details>` body so
 * LLM thinking traces or tool outputs cannot prematurely terminate the fold block.
 */
export function sanitizeDetailsBody(content: string): string {
  if (!content) return ''
  return content.replace(/<\/(\s*details\b)/gi, '&lt;/$1')
}

export function wrapFencedCodeBlock(content: string, lang = '', indent = ''): string {
  const fence = computeSafeFence(content, 3)
  const normalized = content.replace(/\r\n/g, '\n')
  if (!indent) {
    return `${fence}${lang}\n${normalized}\n${fence}`
  }
  const indentedBody = normalized
    .split('\n')
    .map((line) => `${indent}${line}`)
    .join('\n')
  return `${indent}${fence}${lang}\n${indentedBody}\n${indent}${fence}`
}

function formatExportToolOutput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= MAX_EXPORT_TOOL_OUTPUT_CHARS) {
    return trimmed
  }
  return `${trimmed.slice(0, MAX_EXPORT_TOOL_OUTPUT_CHARS)}\n… (已截断，共 ${trimmed.length} 字符)`
}

export function formatSessionMarkdown(input: {
  project: Project
  session: Session
  messages: ChatMessage[]
  usageSummary: SessionUsageSummary
  options: MarkdownExportOptions
  effectiveRootPath?: string
}): MarkdownExportResult {
  const { project, session, messages, usageSummary, options, effectiveRootPath } = input
  const lines: string[] = []
  const displayRootPath = effectiveRootPath || session.worktreePath || project.rootPath

  lines.push(`# ${session.title}`, '')
  lines.push(`- **项目**：${project.name} (\`${displayRootPath}\`)`)
  if (session.worktreePath) {
    const branchLabel = session.worktreeBranch ? `\`${session.worktreeBranch}\`` : 'detached HEAD'
    const baseLabel = session.worktreeBaseRef ? `（基线 \`${session.worktreeBaseRef}\`）` : ''
    lines.push(`- **Worktree**：${branchLabel}${baseLabel}`)
  }
  lines.push(`- **引擎 / 模型**：\`${session.engine}\` / \`${session.model ?? 'default'}\``)
  lines.push(`- **权限模式**：\`${session.mode}\``)
  lines.push(`- **导出时间**：${new Date().toISOString()}`)
  if (session.tags.length > 0) {
    lines.push(`- **标签**：${session.tags.map((t) => `\`${t}\``).join(' ')}`)
  }
  lines.push('')

  if (options.includeUsageHeader) {
    const cachePct = (usageSummary.cacheHitRate * 100).toFixed(1)
    lines.push('## Token 与上下文汇总', '')
    lines.push('| 轮次 | Input | Output | Cached Read | Cached Write | Reasoning | Total | Cache 命中率 |')
    lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|')
    lines.push(
      `| ${usageSummary.turnCount} | ${usageSummary.inputTokens} | ${usageSummary.outputTokens} | ${usageSummary.cachedReadTokens} | ${usageSummary.cachedWriteTokens} | ${usageSummary.reasoningTokens} | ${usageSummary.totalTokens} | ${cachePct}% |`
    )
    lines.push('')
  }

  lines.push('---', '')

  for (const msg of messages) {
    const ts = new Date(msg.createdAt).toLocaleString('zh-CN', { hour12: false })
    if (msg.role === 'checkpoint' && msg.checkpoint) {
      lines.push(`### [Checkpoint] ${msg.checkpoint.checkpointId} (${ts})`, '')
      lines.push('<details>', `<summary>自动压缩检查点：${msg.checkpoint.triggerReason}</summary>`, '')
      lines.push(sanitizeDetailsBody(msg.checkpoint.summaryMarkdown.trim()), '', '</details>', '')
      continue
    }

    const heading =
      msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'System'
    lines.push(`### ${heading} (${ts})`, '')

    if (options.includeThinking && msg.thinking && msg.thinking.trim()) {
      lines.push('<details>', '<summary>思考过程</summary>', '')
      lines.push(sanitizeDetailsBody(msg.thinking.trim()), '', '</details>', '')
    }

    if (msg.steps && msg.steps.length > 0) {
      lines.push('<details>', `<summary>执行步骤 (${msg.steps.length})</summary>`, '')
      if (msg.stepsExplanation) {
        lines.push(`> ${sanitizeDetailsBody(msg.stepsExplanation.trim())}`, '')
      }
      for (const step of msg.steps) {
        const mark = step.status === 'done' ? 'x' : ' '
        const suffix =
          step.status === 'in_progress'
            ? ' _（进行中）_'
            : step.status === 'failed'
              ? ' _（失败）_'
              : step.status === 'skipped'
                ? ' _（已跳过）_'
                : ''
        lines.push(`- [${mark}] ${sanitizeDetailsBody(step.title)}${suffix}`)
      }
      lines.push('', '</details>', '')
    }

    if (options.includeToolCalls && msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push('<details>', `<summary>工具调用 (${msg.toolCalls.length})</summary>`, '')
      for (const tc of msg.toolCalls) {
        lines.push(`- **${tc.name}** [\`${tc.status}\`]`)
        const argsText = tc.argsPreview ? sanitizeDetailsBody(tc.argsPreview.trim()) : ''
        if (argsText) {
          lines.push('', '  参数：', '', wrapFencedCodeBlock(argsText, 'text', '  '))
        }
        const outputRaw = tc.outputPreview ? formatExportToolOutput(tc.outputPreview) : ''
        const outputText = outputRaw ? sanitizeDetailsBody(outputRaw) : ''
        if (outputText) {
          const outputLabel = tc.status === 'error' ? '错误输出：' : '输出：'
          lines.push('', `  ${outputLabel}`, '', wrapFencedCodeBlock(outputText, 'text', '  '))
        }
      }
      lines.push('', '</details>', '')
    }

    if (msg.attachments && msg.attachments.length > 0) {
      lines.push(
        `> 附件：${msg.attachments.map((a) => `\`${a.fileName}\``).join(', ')}`,
        ''
      )
    }

    if (msg.content.trim()) {
      lines.push(msg.content.trim(), '')
    } else if (msg.questions && msg.questions.length > 0) {
      for (const q of msg.questions) {
        lines.push(`**${q.question}**`, '')
        q.options.forEach((opt, idx) => {
          lines.push(`- [${idx + 1}] ${opt}`)
        })
        lines.push('')
      }
    } else {
      lines.push('_（无文本内容）_', '')
    }
  }

  const datePart = new Date().toISOString().slice(0, 10)
  const fileName = `${datePart}-${sanitizeFileName(session.title)}.md`
  return {
    fileName,
    markdown: `${lines.join('\n').trimEnd()}\n`
  }
}
