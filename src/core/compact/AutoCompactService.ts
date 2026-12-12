import fs from 'node:fs'
import path from 'node:path'
import type { EngineId, UnifiedUsage } from '@shared/events'
import type {
  AutoCompactConfig,
  ChatCheckpointItem,
  ChatMessage,
  Session
} from '@shared/types'
import type { PatchbayPaths } from '../paths'

export interface AutoCompactEvaluation {
  shouldCompact: boolean
  reason: string | null
  effectiveMaxTokens: number | null
  effectiveContextRatio: number | null
}

export function resolveEffectiveAutoCompactThresholds(
  config: AutoCompactConfig,
  engine: EngineId,
  model?: string | null
): { enabled: boolean; maxTokens: number | null; contextRatio: number | null } {
  const engineOverride = config.overrides[engine]
  const modelKey = model ? `${engine}:${model}` : null
  const modelOverride = modelKey ? config.overrides[modelKey] : undefined

  const enabled = modelOverride?.enabled ?? engineOverride?.enabled ?? config.enabled
  const maxTokens =
    modelOverride?.maxTokens !== undefined
      ? modelOverride.maxTokens
      : engineOverride?.maxTokens !== undefined
        ? engineOverride.maxTokens
        : config.maxTokens
  const contextRatio =
    modelOverride?.contextRatio !== undefined
      ? modelOverride.contextRatio
      : engineOverride?.contextRatio !== undefined
        ? engineOverride.contextRatio
        : config.contextRatio

  return { enabled, maxTokens, contextRatio }
}

export function evaluateAutoCompact(
  config: AutoCompactConfig,
  session: Pick<Session, 'engine' | 'model'>,
  usage: Pick<UnifiedUsage, 'contextUsed' | 'contextWindow' | 'totalTokens'>
): AutoCompactEvaluation {
  const effective = resolveEffectiveAutoCompactThresholds(config, session.engine, session.model)
  if (!effective.enabled) {
    return {
      shouldCompact: false,
      reason: null,
      effectiveMaxTokens: effective.maxTokens,
      effectiveContextRatio: effective.contextRatio
    }
  }

  // Auto-compact MUST evaluate only trusted single-turn context occupancy (`contextUsed`),
  // NEVER cumulative multi-step billing `totalTokens` (which can be 5x-50x larger than the window).
  const used =
    typeof usage.contextUsed === 'number' && Number.isFinite(usage.contextUsed)
      ? usage.contextUsed
      : null
  if (!used || used <= 0) {
    return {
      shouldCompact: false,
      reason: null,
      effectiveMaxTokens: effective.maxTokens,
      effectiveContextRatio: effective.contextRatio
    }
  }

  if (effective.maxTokens !== null && used >= effective.maxTokens) {
    return {
      shouldCompact: true,
      reason: `上下文已达绝对上限 (${used.toLocaleString()} >= ${effective.maxTokens.toLocaleString()} tokens)`,
      effectiveMaxTokens: effective.maxTokens,
      effectiveContextRatio: effective.contextRatio
    }
  }

  if (
    effective.contextRatio !== null &&
    usage.contextWindow &&
    usage.contextWindow > 0 &&
    used / usage.contextWindow >= effective.contextRatio
  ) {
    const pct = ((used / usage.contextWindow) * 100).toFixed(1)
    const thresholdPct = (effective.contextRatio * 100).toFixed(0)
    return {
      shouldCompact: true,
      reason: `上下文窗口占比已达阈值 (${pct}% >= ${thresholdPct}%)`,
      effectiveMaxTokens: effective.maxTokens,
      effectiveContextRatio: effective.contextRatio
    }
  }

  return {
    shouldCompact: false,
    reason: null,
    effectiveMaxTokens: effective.maxTokens,
    effectiveContextRatio: effective.contextRatio
  }
}

export class AutoCompactService {
  constructor(private readonly paths: PatchbayPaths) {}

  writeCheckpoint(input: {
    session: Session
    messages: ChatMessage[]
    triggerReason: string
    changedFiles?: string[]
  }): ChatCheckpointItem {
    this.paths.ensureSessionDirs(input.session.id)
    const dir = this.paths.sessionCheckpointsDir(input.session.id)
    let nextNum = fs.readdirSync(dir).reduce((max, name) => {
      const match = /^ckpt-(\d+)\.md$/i.exec(name)
      return match && BigInt(match[1]) > max ? BigInt(match[1]) : max
    }, 0n) + 1n
    const createdAt = Date.now()

    const recentMessages = input.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-8)

    const lines: string[] = [
      '',
      '',
      `- **触发原因**：${input.triggerReason}`,
      `- **引擎 / 模型**：\`${input.session.engine}\` / \`${input.session.model ?? 'default'}\``,
      `- **生成时间**：${new Date(createdAt).toISOString()}`,
      ''
    ]

    if (input.changedFiles && input.changedFiles.length > 0) {
      lines.push('## 本会话关联改动文件', '')
      for (const f of input.changedFiles) {
        lines.push(`- \`${f}\``)
      }
      lines.push('')
    }

    lines.push('## 近期上下文要点', '')
    if (recentMessages.length === 0) {
      lines.push('_暂无历史消息_')
    } else {
      for (const msg of recentMessages) {
        const label = msg.role === 'user' ? 'User' : 'Assistant'
        const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, 280)
        lines.push(`- **${label}**：${snippet || '(空)'}`)
      }
    }

    let checkpointId: string, filePath: string, summaryMarkdown: string
    while (true) {
      checkpointId = `ckpt-${String(nextNum++).padStart(3, '0')}`
      filePath = path.join(dir, `${checkpointId}.md`)
      lines[0] = `# Checkpoint ${checkpointId} — ${input.session.title}`
      summaryMarkdown = lines.join('\n') + '\n'
      try {
        fs.writeFileSync(filePath, summaryMarkdown, { encoding: 'utf8', flag: 'wx' })
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
    }

    return {
      checkpointId,
      filePath,
      summaryMarkdown,
      triggerReason: input.triggerReason,
      createdAt
    }
  }
}
