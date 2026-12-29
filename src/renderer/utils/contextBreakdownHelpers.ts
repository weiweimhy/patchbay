import type { EngineId } from '@shared/events'
import { getEngineDisplayName } from './engineLabels'
import type { AutoCompactConfig, SessionUsageSummary } from '@shared/types'
import { createChatQuoteItem, type ChatQuoteItem } from './chatSelectionHelpers'
import { formatContextWindow, formatPercent, formatTokenCompact, formatTokenExact } from './usageReportHelpers'

export interface EffectiveAutoCompactPolicy {
  enabled: boolean
  maxTokens: number | null
  contextRatio: number | null
}

export interface StackedBarSegment {
  key: string
  label: string
  tokens: number
  /** Clamped percentage in [0, 100], summing <= 100 across segments. */
  percent: number
}

export interface ContextWindowBreakdown {
  hasKnownWindow: boolean
  isStale: boolean
  usedTokens: number | null
  windowTokens: number | null
  /** Clamped ratio in [0, 1]. */
  usedRatio: number
  /** Integer percentage in [0, 100]. */
  usedPercent: number
  remainingTokens: number | null
  /** Exact token count at which warning severity activates (if window or maxTokens known). */
  warnThresholdTokens: number | null
  warnThresholdRatio: number | null
  tokensUntilWarn: number | null
  warnReached: boolean
  /** Exact token count at which auto-compact triggers (null when disabled or unconfigured). */
  compactThresholdTokens: number | null
  compactThresholdRatio: number | null
  tokensUntilCompact: number | null
  compactReached: boolean
  severity: 'normal' | 'warn' | 'danger'
}

export interface CumulativeUsageBreakdown {
  turnCount: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  uncachedInputTokens: number
  reasoningTokens: number
  visibleOutputTokens: number
  /** Cache read hit rate over total input tokens in [0, 1]. */
  cacheHitRate: number
  /** Pure-CSS stacked segments for cumulative input tokens. */
  inputSegments: StackedBarSegment[]
  /** Pure-CSS stacked segments for cumulative output tokens. */
  outputSegments: StackedBarSegment[]
}

export interface SessionContextBreakdown {
  window: ContextWindowBreakdown
  cumulative: CumulativeUsageBreakdown
}

export function resolveEffectiveAutoCompactPolicy(
  policy: AutoCompactConfig | null | undefined,
  engine: EngineId,
  model: string | null
): EffectiveAutoCompactPolicy {
  if (!policy) {
    return { enabled: false, maxTokens: null, contextRatio: null }
  }
  const byEngine = policy.overrides?.[engine]
  const byModel = model ? policy.overrides?.[model] : undefined
  const rawMax = byModel?.maxTokens ?? byEngine?.maxTokens ?? policy.maxTokens ?? null
  const rawRatio = byModel?.contextRatio ?? byEngine?.contextRatio ?? policy.contextRatio ?? null
  return {
    enabled: Boolean(policy.enabled),
    maxTokens: typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : null,
    contextRatio:
      typeof rawRatio === 'number' && Number.isFinite(rawRatio) && rawRatio > 0
        ? Math.min(1, rawRatio)
        : null
  }
}

function buildSegments(
  items: ReadonlyArray<{ key: string; label: string; tokens: number }>,
  reportedTotal: number
): StackedBarSegment[] {
  const sanitized = items.map((item) => ({
    ...item,
    tokens: Math.max(0, Math.floor(Number.isFinite(item.tokens) ? item.tokens : 0))
  }))
  const sum = sanitized.reduce((acc, item) => acc + item.tokens, 0)
  const denominator = Math.max(
    Math.max(0, Math.floor(Number.isFinite(reportedTotal) ? reportedTotal : 0)),
    sum
  )
  if (denominator <= 0) {
    return sanitized.map((item) => ({ ...item, percent: 0 }))
  }
  let remainingPct = 100
  return sanitized.map((item, idx) => {
    if (item.tokens <= 0) {
      return { ...item, percent: 0 }
    }
    const rawPct = (item.tokens / denominator) * 100
    const clamped =
      idx === sanitized.length - 1
        ? Math.max(0, Math.min(remainingPct, Math.round(rawPct * 10) / 10))
        : Math.max(0, Math.min(remainingPct, Math.round(rawPct * 10) / 10))
    remainingPct = Math.max(0, Math.round((remainingPct - clamped) * 10) / 10)
    return {
      ...item,
      percent: clamped
    }
  })
}

/**
 * Computes two strictly separated telemetry dimensions for the composer Context popover:
 * 1. Single-turn current context window (`latestContextUsed / contextWindow`) and exact
 *    headroom to both warning and auto-compact thresholds.
 * 2. Cumulative session billing (`SessionUsageSummary`) broken down into pure-CSS stacked
 *    bar segments for input (cached read / cached write / uncached new) and output (visible / reasoning).
 */
export function computeSessionContextBreakdown(input: {
  contextUsed: number | null | undefined
  contextWindow: number | null | undefined
  isContextStale?: boolean
  usageSummary?: SessionUsageSummary | null
  effectiveAutoCompact?: EffectiveAutoCompactPolicy | null
}): SessionContextBreakdown {
  const isStale = Boolean(input.isContextStale)
  const windowTokens =
    typeof input.contextWindow === 'number' &&
    Number.isFinite(input.contextWindow) &&
    input.contextWindow > 0
      ? Math.floor(input.contextWindow)
      : null
  const rawUsed =
    typeof input.contextUsed === 'number' &&
    Number.isFinite(input.contextUsed) &&
    input.contextUsed >= 0
      ? Math.floor(input.contextUsed)
      : null
  const usedTokens = isStale ? null : rawUsed
  const hasKnownWindow = Boolean(!isStale && windowTokens !== null && windowTokens > 0)

  const usedRatio =
    hasKnownWindow && usedTokens !== null && windowTokens !== null
      ? Math.min(1, Math.max(0, usedTokens / windowTokens))
      : 0
  const usedPercent = Math.round(usedRatio * 100)
  const remainingTokens =
    hasKnownWindow && windowTokens !== null && usedTokens !== null
      ? Math.max(0, windowTokens - usedTokens)
      : null

  const compact = input.effectiveAutoCompact ?? { enabled: false, maxTokens: null, contextRatio: null }

  // Effective auto-compact trigger tokens & ratio
  let compactThresholdTokens: number | null = null
  let compactThresholdRatio: number | null = null
  if (compact.enabled) {
    const tokenCandidates: number[] = []
    if (compact.maxTokens !== null) {
      tokenCandidates.push(compact.maxTokens)
    }
    if (compact.contextRatio !== null && windowTokens !== null) {
      tokenCandidates.push(Math.round(compact.contextRatio * windowTokens))
    }
    if (tokenCandidates.length > 0) {
      compactThresholdTokens = Math.min(...tokenCandidates)
    }
    if (windowTokens !== null && compactThresholdTokens !== null) {
      compactThresholdRatio = Math.min(1, Math.max(0, compactThresholdTokens / windowTokens))
    } else if (compact.contextRatio !== null) {
      compactThresholdRatio = compact.contextRatio
    }
  }

  // Warning threshold (65% of window, or 10% below auto-compact ratio, or 85% of absolute maxTokens)
  let warnThresholdTokens: number | null = null
  let warnThresholdRatio: number | null = null
  if (windowTokens !== null) {
    const warnRatios = [0.65]
    if (compactThresholdRatio !== null) {
      warnRatios.push(Math.max(0.55, compactThresholdRatio - 0.1))
    }
    const tokenWarnCandidates = warnRatios.map((r) => Math.round(r * windowTokens))
    if (compact.enabled && compact.maxTokens !== null) {
      tokenWarnCandidates.push(Math.round(compact.maxTokens * 0.85))
    }
    warnThresholdTokens = Math.min(...tokenWarnCandidates)
    warnThresholdRatio = Math.min(1, Math.max(0, warnThresholdTokens / windowTokens))
  } else if (compact.enabled && compact.maxTokens !== null) {
    warnThresholdTokens = Math.round(compact.maxTokens * 0.85)
  }

  const tokensUntilWarn =
    !isStale && warnThresholdTokens !== null && usedTokens !== null
      ? Math.max(0, warnThresholdTokens - usedTokens)
      : null
  const warnReached =
    !isStale && warnThresholdTokens !== null && usedTokens !== null && usedTokens >= warnThresholdTokens

  const tokensUntilCompact =
    !isStale && compactThresholdTokens !== null && usedTokens !== null
      ? Math.max(0, compactThresholdTokens - usedTokens)
      : null
  const compactReached =
    !isStale &&
    compactThresholdTokens !== null &&
    usedTokens !== null &&
    usedTokens >= compactThresholdTokens

  const hitDanger =
    !isStale &&
    (usedRatio >= 0.85 ||
      (compact.enabled &&
        compact.maxTokens !== null &&
        usedTokens !== null &&
        usedTokens >= compact.maxTokens))
  const severity: 'normal' | 'warn' | 'danger' = isStale
    ? 'normal'
    : hitDanger
      ? 'danger'
      : warnReached || usedRatio >= 0.65
        ? 'warn'
        : 'normal'

  // Cumulative billing dimension
  const usage = input.usageSummary
  const turnCount = Math.max(0, Math.floor(usage?.turnCount ?? 0))
  const inputTokens = Math.max(0, Math.floor(usage?.inputTokens ?? 0))
  const outputTokens = Math.max(0, Math.floor(usage?.outputTokens ?? 0))
  const cachedReadTokens = Math.max(0, Math.floor(usage?.cachedReadTokens ?? 0))
  const cachedWriteTokens = Math.max(0, Math.floor(usage?.cachedWriteTokens ?? 0))
  const reasoningTokens = Math.max(0, Math.floor(usage?.reasoningTokens ?? 0))
  const totalTokens = Math.max(0, Math.floor(usage?.totalTokens ?? inputTokens + outputTokens))

  const uncachedInputTokens = Math.max(0, inputTokens - cachedReadTokens - cachedWriteTokens)
  const visibleOutputTokens = Math.max(0, outputTokens - reasoningTokens)
  const cacheHitRate =
    inputTokens > 0 ? Math.min(1, Math.max(0, cachedReadTokens / inputTokens)) : 0

  const inputSegments = buildSegments(
    [
      { key: 'cached-read', label: '缓存读取', tokens: cachedReadTokens },
      { key: 'cached-write', label: '缓存写入', tokens: cachedWriteTokens },
      { key: 'uncached', label: '新增未命中', tokens: uncachedInputTokens }
    ],
    inputTokens
  )

  const outputSegments = buildSegments(
    [
      { key: 'visible', label: '正文输出', tokens: visibleOutputTokens },
      { key: 'reasoning', label: '推理思考', tokens: reasoningTokens }
    ],
    outputTokens
  )

  return {
    window: {
      hasKnownWindow,
      isStale,
      usedTokens,
      windowTokens,
      usedRatio,
      usedPercent,
      remainingTokens,
      warnThresholdTokens,
      warnThresholdRatio,
      tokensUntilWarn,
      warnReached,
      compactThresholdTokens,
      compactThresholdRatio,
      tokensUntilCompact,
      compactReached,
      severity
    },
    cumulative: {
      turnCount,
      totalTokens,
      inputTokens,
      outputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      uncachedInputTokens,
      reasoningTokens,
      visibleOutputTokens,
      cacheHitRate,
      inputSegments,
      outputSegments
    }
  }
}

/**
 * Generates a read-only side-chat analysis prompt & summary quote carrying both
 * verified dimensions (single-turn context window vs cumulative session billing)
 * so the user can diagnose context bloat and decide on compaction / slimming steps.
 */
export function buildContextSlimmingAnalysisPrompt(input: {
  sessionTitle: string
  engine: EngineId
  model: string | null
  messageCount: number
  breakdown: SessionContextBreakdown
}): { prompt: string; quote: ChatQuoteItem | null } {
  const { window: win, cumulative: cum } = input.breakdown
  const engineLabel = getEngineDisplayName(input.engine)

  const windowLines: string[] = ['【当前上下文窗口（单轮实时占用）】']
  if (win.isStale) {
    windowLines.push('- 状态：刚完成 Checkpoint 压缩，下轮对话后刷新最新占用')
  } else if (win.hasKnownWindow && win.usedTokens !== null && win.windowTokens !== null) {
    windowLines.push(
      `- 实时占用：${formatTokenCompact(win.usedTokens)} / ${formatContextWindow(win.windowTokens)} (${win.usedPercent}% · 精确 ${formatTokenExact(win.usedTokens)} / ${formatTokenExact(win.windowTokens)})`
    )
    if (win.remainingTokens !== null) {
      windowLines.push(`- 窗口余量：${formatTokenCompact(win.remainingTokens)}`)
    }
  } else if (win.usedTokens !== null && win.usedTokens > 0) {
    windowLines.push(`- 实时占用：${formatTokenCompact(win.usedTokens)} tokens（模型窗口上限未知）`)
  } else {
    windowLines.push('- 实时占用：尚未上报')
  }

  if (!win.isStale && win.warnThresholdTokens !== null) {
    windowLines.push(
      win.warnReached
        ? `- 提醒阈值：已触达（阈值 ${formatTokenCompact(win.warnThresholdTokens)}）`
        : `- 距提醒阈值余量：${formatTokenCompact(win.tokensUntilWarn)}（阈值 ${formatTokenCompact(win.warnThresholdTokens)}）`
    )
  }
  if (!win.isStale && win.compactThresholdTokens !== null) {
    windowLines.push(
      win.compactReached
        ? `- 自动压缩阈值：已触达（阈值 ${formatTokenCompact(win.compactThresholdTokens)}）`
        : `- 距自动压缩余量：${formatTokenCompact(win.tokensUntilCompact)}（阈值 ${formatTokenCompact(win.compactThresholdTokens)}）`
    )
  }

  const cumulativeLines: string[] = [
    `【全会话累计计费（跨 ${cum.turnCount} 轮累加，不等同单轮窗口）】`,
    `- 累计总量：${formatTokenCompact(cum.totalTokens)}（精确 ${formatTokenExact(cum.totalTokens)}）`,
    `- 累计输入：${formatTokenCompact(cum.inputTokens)}（缓存读取 ${formatTokenCompact(cum.cachedReadTokens)} · 命中率 ${formatPercent(cum.cacheHitRate, 1)} · 缓存写入 ${formatTokenCompact(cum.cachedWriteTokens)} · 新增未命中 ${formatTokenCompact(cum.uncachedInputTokens)}）`,
    `- 累计输出：${formatTokenCompact(cum.outputTokens)}（正文 ${formatTokenCompact(cum.visibleOutputTokens)} · 推理 ${formatTokenCompact(cum.reasoningTokens)}）`
  ]

  const metaLine = `会话：「${input.sessionTitle}」 · 引擎：${engineLabel}${input.model ? ` · 模型：${input.model}` : ''} · 已落盘消息：${input.messageCount} 条`
  const summaryText = [metaLine, '', ...windowLines, '', ...cumulativeLines].join('\n')

  const quote = createChatQuoteItem({
    text: summaryText,
    role: 'system'
  })

  const prompt =
    '请仅做只读分析（不要修改任何文件或执行写操作）：结合以上当前上下文窗口与全会话累计计费拆解数据，以及主会话历史对话特征，分析当前上下文增长与缓存命中的主要原因，并给出 3–5 条可执行且按优先级排序的上下文瘦身/压缩/拆分会话建议。'

  return { prompt, quote }
}
