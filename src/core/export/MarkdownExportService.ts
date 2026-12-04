import type {
  ChatMessage,
  MarkdownExportOptions,
  MarkdownExportResult,
  Project,
  Session,
  SessionUsageSummary
} from '@shared/types'

function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '-')
    .slice(0, 64)
  return cleaned || 'session'
}

export function formatSessionMarkdown(input: {
  project: Project
  session: Session
  messages: ChatMessage[]
  usageSummary: SessionUsageSummary
  options: MarkdownExportOptions
}): MarkdownExportResult {
  const { project, session, messages, usageSummary, options } = input
  const lines: string[] = []

  lines.push(`# ${session.title}`, '')
  lines.push(`- **项目**：${project.name} (\`${project.rootPath}\`)`)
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
      lines.push(msg.checkpoint.summaryMarkdown.trim(), '', '</details>', '')
      continue
    }

    const heading =
      msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'System'
    lines.push(`### ${heading} (${ts})`, '')

    if (options.includeThinking && msg.thinking && msg.thinking.trim()) {
      lines.push('<details>', '<summary>思考过程</summary>', '')
      lines.push(msg.thinking.trim(), '', '</details>', '')
    }

    if (options.includeToolCalls && msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push('<details>', `<summary>工具调用 (${msg.toolCalls.length})</summary>`, '')
      for (const tc of msg.toolCalls) {
        lines.push(`- **${tc.name}** [\`${tc.status}\`] ${tc.argsPreview ? `\`${tc.argsPreview}\`` : ''}`)
      }
      lines.push('', '</details>', '')
    }

    if (msg.attachments && msg.attachments.length > 0) {
      lines.push(
        `> 附件：${msg.attachments.map((a) => `\`${a.fileName}\``).join(', ')}`,
        ''
      )
    }

    lines.push(msg.content.trim() || '_（无文本内容）_', '')
  }

  const datePart = new Date().toISOString().slice(0, 10)
  const fileName = `${datePart}-${sanitizeFileName(session.title)}.md`
  return {
    fileName,
    markdown: `${lines.join('\n').trimEnd()}\n`
  }
}
