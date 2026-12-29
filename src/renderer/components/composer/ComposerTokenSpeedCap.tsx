import React, { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeftRight,
  BarChart3,
  ChevronDown,
  ChevronUp,
  Folder,
  GitBranch,
  Loader2,
  MessagesSquare,
  Minimize2,
  Monitor,
  Radio,
  SlidersHorizontal,
  X
} from 'lucide-react'
import type { EngineId, RateLimitInfo, RateLimitWindow } from '@shared/events'
import type { AutoCompactConfig, ChatMessage, Project, Session, SessionUsageSummary } from '@shared/types'
import { useChatStore } from '../../stores/chatStore'
import {
  computeSessionContextBreakdown,
  resolveEffectiveAutoCompactPolicy
} from '../../utils/contextBreakdownHelpers'
import { shouldHighlightCompactAndSend } from '../../utils/composerHelpers'
import {
  buildQuotaGroupSummaryLines,
  evaluateQuotaWindowTone,
  formatContextWindow,
  formatPercent,
  formatQuotaWindowPercentages,
  formatRawQuotaUsedPercent,
  formatResetCountdown,
  formatResetTime,
  formatTokenCompact,
  formatTokenExact,
  isQuotaLowWatermark
} from '../../utils/usageReportHelpers'
import {
  buildSpeedChartSeries,
  computeComposerTokenSpeed,
  formatCompactQuotaWindowLabel,
  formatSpeedDuration,
  formatTokenSpeed,
  formatTokenSpeedNumber,
  INLINE_SPEED_BAR_COUNT,
  type CompletedTurnSpeedRecord,
  type LiveTokenSpeedSample
} from '../../utils/tokenSpeedHelpers'
import { SpeedMiniSparkBars } from '../TokenSpeedChart'

export interface SessionContextMetrics {
  contextUsed?: number | null
  contextWindow?: number | null
  contextCompactedStale?: boolean
  usageSummary?: SessionUsageSummary
  autoCompact?: AutoCompactConfig | null
}

export interface ComposerHostContext {
  label: string
  isRemote: boolean
  tone: 'local' | 'connected' | 'warn' | 'error'
}

export interface ComposerTokenSpeedSource {
  turnStartedAt?: number
  liveSpeed?: LiveTokenSpeedSample
  hasRunningToolCall?: boolean
  lastCompletedSpeed?: CompletedTurnSpeedRecord | null
  messages: ChatMessage[]
}

export interface ComposerContextViewModel {
  isContextStale: boolean
  ctxUsed: number | null
  ctxWindow: number | null
  usage: SessionUsageSummary | undefined
  effectiveCompact: ReturnType<typeof resolveEffectiveAutoCompactPolicy>
  contextBreakdown: ReturnType<typeof computeSessionContextBreakdown>
  hasKnownWindow: boolean
  contextRatio: number
  contextPct: number
  compactAndSendHint: ReturnType<typeof shouldHighlightCompactAndSend>
  contextRemaining: number | null
  compactThresholdRatio: number | null
  warnThresholdRatio: number | null
  contextSeverity: ReturnType<typeof computeSessionContextBreakdown>['window']['severity']
  ringRadius: number
  ringCircumference: number
  ringOffset: number
  compactTriggerSummary: { label: string; tooltip: string | undefined }
  contextPillLabel: string
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  uncachedInputTokens: number
  visibleOutputTokens: number
  cacheHitPctLabel: string
  contextTooltip: string
}

export function useComposerContextMetrics(params: {
  sessionContext?: SessionContextMetrics
  session: Session
  isCompacting: boolean
  hasConversation: boolean
}): ComposerContextViewModel {
  const { sessionContext, session, isCompacting, hasConversation } = params

  const liveUsage = useChatStore((s) => (session.id ? s.liveUsageBySession[session.id] : undefined))
  const isContextStale = Boolean(sessionContext?.contextCompactedStale)
  const rawCtxUsed =
    liveUsage?.contextUsed ?? sessionContext?.contextUsed ?? sessionContext?.usageSummary?.latestContextUsed ?? null
  const ctxWindow =
    liveUsage?.contextWindow ??
    sessionContext?.contextWindow ??
    sessionContext?.usageSummary?.latestContextWindow ??
    null
  const usage = sessionContext?.usageSummary

  const effectiveCompact = useMemo(
    () => resolveEffectiveAutoCompactPolicy(sessionContext?.autoCompact, session.engine, session.model),
    [sessionContext?.autoCompact, session.engine, session.model]
  )

  const contextBreakdown = useMemo(
    () =>
      computeSessionContextBreakdown({
        contextUsed: rawCtxUsed,
        contextWindow: ctxWindow,
        isContextStale,
        usageSummary: usage,
        effectiveAutoCompact: effectiveCompact
      }),
    [rawCtxUsed, ctxWindow, isContextStale, usage, effectiveCompact]
  )

  const ctxUsed = contextBreakdown.window.usedTokens
  const hasKnownWindow = contextBreakdown.window.hasKnownWindow
  const contextRatio = contextBreakdown.window.usedRatio
  const contextPct = contextBreakdown.window.usedPercent

  const compactAndSendHint = useMemo(
    () =>
      shouldHighlightCompactAndSend({
        contextRatio,
        isContextStale,
        hasMessages: hasConversation,
        lastActiveAt: session.lastActiveAt
      }),
    [contextRatio, isContextStale, hasConversation, session.lastActiveAt]
  )

  const contextRemaining = contextBreakdown.window.remainingTokens
  const compactThresholdRatio = contextBreakdown.window.compactThresholdRatio
  const warnThresholdRatio = contextBreakdown.window.warnThresholdRatio
  const contextSeverity = contextBreakdown.window.severity

  const ringRadius = 6
  const ringCircumference = 2 * Math.PI * ringRadius
  const ringOffset = ringCircumference * (1 - contextRatio)

  const compactTriggerSummary = useMemo(() => {
    if (!effectiveCompact.enabled) {
      return { label: '自动压缩：已关闭', tooltip: undefined as string | undefined }
    }
    const ratio =
      effectiveCompact.contextRatio && effectiveCompact.contextRatio > 0
        ? effectiveCompact.contextRatio
        : null
    const maxTokens =
      effectiveCompact.maxTokens && effectiveCompact.maxTokens > 0
        ? effectiveCompact.maxTokens
        : null
    const ratioPct = ratio !== null ? Math.round(ratio * 100) : null

    if (ratio === null && maxTokens === null) {
      return {
        label: '自动压缩：未设阈值',
        tooltip: '已开启自动压缩，但当前模型未配置比例或绝对上限'
      }
    }

    if (ctxWindow && ctxWindow > 0) {
      const ratioTokens = ratio !== null ? Math.round(ratio * ctxWindow) : null
      const effectiveTokens =
        ratioTokens !== null && maxTokens !== null
          ? Math.min(ratioTokens, maxTokens)
          : (maxTokens ?? ratioTokens)!
      const effectivePct = Math.round(Math.min(1, effectiveTokens / ctxWindow) * 100)
      const label = `自动压缩：≥${formatTokenCompact(effectiveTokens)} (${effectivePct}%)`

      let tooltip: string
      if (ratioTokens !== null && maxTokens !== null && ratioPct !== null) {
        tooltip = `双阈值先到者触发：窗口 ≥ ${ratioPct}% (${formatTokenCompact(ratioTokens)}) 或 用量 ≥ ${formatTokenCompact(maxTokens)}；当前在 ${formatTokenCompact(effectiveTokens)} (${effectivePct}%) 触发`
      } else if (ratioTokens !== null && ratioPct !== null) {
        tooltip = `窗口占比 ≥ ${ratioPct}% (${formatTokenCompact(ratioTokens)} / ${formatContextWindow(ctxWindow)}) 时自动压缩`
      } else {
        tooltip = `上下文用量 ≥ ${formatTokenCompact(effectiveTokens)} (${effectivePct}%) 时自动压缩`
      }
      return { label, tooltip }
    }

    if (ratioPct !== null && maxTokens !== null) {
      return {
        label: `自动压缩：≥${ratioPct}% 或 ${formatTokenCompact(maxTokens)}`,
        tooltip: '双阈值按先达到者触发自动压缩（首轮响应获取窗口上限后显示具体触发值）'
      }
    }
    if (ratioPct !== null) {
      return { label: `自动压缩：≥${ratioPct}%`, tooltip: `窗口占比 ≥ ${ratioPct}% 时自动压缩` }
    }
    return {
      label: `自动压缩：≥${formatTokenCompact(maxTokens)}`,
      tooltip: `上下文用量 ≥ ${formatTokenCompact(maxTokens)} 时自动压缩`
    }
  }, [effectiveCompact, ctxWindow])

  const contextPillLabel = isCompacting
    ? '压缩中…'
    : isContextStale
      ? '已压缩'
      : hasKnownWindow
        ? `${formatTokenCompact(ctxUsed)}/${formatContextWindow(ctxWindow)}`
        : ctxUsed && ctxUsed > 0
          ? formatTokenCompact(ctxUsed)
          : '上下文'

  const totalTokens = contextBreakdown.cumulative.totalTokens
  const inputTokens = contextBreakdown.cumulative.inputTokens
  const outputTokens = contextBreakdown.cumulative.outputTokens
  const cachedReadTokens = contextBreakdown.cumulative.cachedReadTokens
  const cachedWriteTokens = contextBreakdown.cumulative.cachedWriteTokens
  const reasoningTokens = contextBreakdown.cumulative.reasoningTokens
  const uncachedInputTokens = contextBreakdown.cumulative.uncachedInputTokens
  const visibleOutputTokens = contextBreakdown.cumulative.visibleOutputTokens
  const cacheHitPctLabel =
    contextBreakdown.cumulative.cacheHitRate > 0
      ? formatPercent(contextBreakdown.cumulative.cacheHitRate, 1)
      : '0%'

  const contextTooltip = isCompacting
    ? '正在创建 Checkpoint 并压缩当前会话上下文…'
    : isContextStale
      ? `已创建 Checkpoint，下轮对话后更新最新窗口占用 · 总计 ${formatTokenCompact(totalTokens)} (↑${formatTokenCompact(inputTokens)} ↓${formatTokenCompact(outputTokens)})（点击展开详情）`
      : hasKnownWindow
        ? `当前会话上下文：${formatTokenCompact(ctxUsed)} / ${formatContextWindow(ctxWindow)} (${contextPct}% · 精确 ${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)}) · 总计 ${formatTokenCompact(totalTokens)} (↑${formatTokenCompact(inputTokens)} ↓${formatTokenCompact(outputTokens)}) · 缓存命中 ${cacheHitPctLabel}（点击展开详情与快捷压缩）`
        : `当前会话上下文占用与累计用量（总计 ${formatTokenCompact(totalTokens)} · ↑${formatTokenCompact(inputTokens)} ↓${formatTokenCompact(outputTokens)}，点击展开详情）`

  return {
    isContextStale,
    ctxUsed,
    ctxWindow,
    usage,
    effectiveCompact,
    contextBreakdown,
    hasKnownWindow,
    contextRatio,
    contextPct,
    compactAndSendHint,
    contextRemaining,
    compactThresholdRatio,
    warnThresholdRatio,
    contextSeverity,
    ringRadius,
    ringCircumference,
    ringOffset,
    compactTriggerSummary,
    contextPillLabel,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    uncachedInputTokens,
    visibleOutputTokens,
    cacheHitPctLabel,
    contextTooltip
  }
}

export interface ComposerContextCapIndicatorProps {
  contextMetrics: ComposerContextViewModel
  contextPopoverOpen: boolean
  onToggleContextPopover: () => void
  onCompactContext?: () => void | Promise<void>
  isSending: boolean
  isCompacting: boolean
}

export const ComposerContextCapIndicator: React.FC<ComposerContextCapIndicatorProps> = ({
  contextMetrics,
  contextPopoverOpen,
  onToggleContextPopover,
  onCompactContext,
  isSending,
  isCompacting
}) => {
  const {
    contextSeverity,
    contextTooltip,
    ringRadius,
    ringCircumference,
    ringOffset,
    contextPillLabel,
    hasKnownWindow,
    contextPct,
    usage
  } = contextMetrics

  return (
    <div className="composer-cap-context-group">
      <button
        type="button"
        className={`composer-context-pill is-cap ${contextSeverity}${contextPopoverOpen ? ' open' : ''}`}
        title={contextTooltip}
        aria-haspopup="dialog"
        aria-expanded={contextPopoverOpen}
        aria-label={contextTooltip}
        onClick={onToggleContextPopover}
      >
        <svg className="context-ring" viewBox="0 0 16 16" aria-hidden="true">
          <circle className="context-ring-track" cx="8" cy="8" r={ringRadius} />
          <circle
            className={`context-ring-fill ${contextSeverity}`}
            cx="8"
            cy="8"
            r={ringRadius}
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringOffset}
          />
        </svg>
        <span
          className={`composer-context-text${hasKnownWindow ? ' has-pct-fallback' : ''}`}
        >
          {contextPillLabel}
        </span>
        {hasKnownWindow && <span className="composer-context-pct">{contextPct}%</span>}
        {!hasKnownWindow && (usage?.totalTokens ?? 0) > 0 && (
          <span className="composer-context-pct">
            ↑{formatTokenCompact(usage?.inputTokens)} ↓{formatTokenCompact(usage?.outputTokens)}
          </span>
        )}
      </button>

      {(contextSeverity !== 'normal' || isCompacting) && onCompactContext && (
        <button
          type="button"
          className={`composer-compact-quick-btn is-cap${isCompacting ? ' is-compacting' : ''}`}
          disabled={isSending || isCompacting}
          title={
            isCompacting
              ? '正在压缩上下文并生成 Checkpoint…'
              : '上下文接近上限，一键压缩释放窗口 (/compact)'
          }
          onClick={() => void onCompactContext()}
        >
          {isCompacting ? <Loader2 size={11} className="spin" /> : <Minimize2 size={11} />}
          <span className="composer-compact-label">{isCompacting ? '压缩中…' : '压缩'}</span>
        </button>
      )}
    </div>
  )
}

export interface ComposerTokenSpeedCapProps {
  sessionId: string
  engine: EngineId
  isSending: boolean
  isCompacting?: boolean
  source?: ComposerTokenSpeedSource | null
  rateLimit?: RateLimitInfo | null
  totalOutputTokens: number
  speedPopoverOpen: boolean
  onToggleSpeedPopover: () => void
  onOpenGlobalUsage?: () => void
  contextMetrics?: ComposerContextViewModel
  contextPopoverOpen?: boolean
  onToggleContextPopover?: () => void
  onCompactContext?: () => void | Promise<void>
}

export const ComposerTokenSpeedCap: React.FC<ComposerTokenSpeedCapProps> = React.memo(
  ({
    sessionId,
    engine,
    isSending,
    isCompacting = false,
    source,
    rateLimit,
    totalOutputTokens,
    speedPopoverOpen,
    onToggleSpeedPopover,
    onOpenGlobalUsage,
    contextMetrics,
    contextPopoverOpen = false,
    onToggleContextPopover,
    onCompactContext
  }) => {
    const storeLiveSpeed = useChatStore((s) =>
      isSending ? s.liveSpeedBySession[sessionId] : undefined
    )
    const hostClockOffsetMs = useChatStore((s) => (isSending ? s.hostClockOffsetMs : 0))
    const resolvedLiveSpeed = source?.liveSpeed ?? storeLiveSpeed
    const [nowTick, setNowTick] = useState(() => Date.now())

    useEffect(() => {
      if (!isSending) return
      setNowTick(Date.now())
      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        setNowTick(Date.now())
      }, 250)
      return () => window.clearInterval(timer)
    }, [isSending])

    const effectiveNow = (isSending ? nowTick : Date.now()) + hostClockOffsetMs

    const snapshot = useMemo(
      () =>
        computeComposerTokenSpeed({
          isSending,
          turnStartedAt: source?.turnStartedAt,
          live: resolvedLiveSpeed,
          hasRunningToolCall: source?.hasRunningToolCall,
          lastCompleted: source?.lastCompletedSpeed,
          messages: source?.messages ?? [],
          now: effectiveNow
        }),
      [
        isSending,
        source?.turnStartedAt,
        resolvedLiveSpeed,
        source?.hasRunningToolCall,
        source?.lastCompletedSpeed,
        source?.messages,
        effectiveNow
      ]
    )

    const inlineSeries = useMemo(
      () =>
        buildSpeedChartSeries({
          snapshot,
          isSending,
          live: resolvedLiveSpeed,
          lastCompleted: source?.lastCompletedSpeed,
          messages: source?.messages ?? [],
          now: effectiveNow,
          slotCount: INLINE_SPEED_BAR_COUNT,
          preferredView: 'auto'
        }),
      [
        snapshot,
        isSending,
        resolvedLiveSpeed,
        source?.lastCompletedSpeed,
        source?.messages,
        effectiveNow
      ]
    )

    const hasSpendControlAlert =
      rateLimit?.spendControlReached === true ||
      rateLimit?.ordinaryUsageAllowed === false ||
      Boolean(rateLimit?.groups?.some((g) => g.spendControlReached === true))

    const quotaWindows = useMemo(() => {
      const list: Array<{
        key: string
        label: string
        remainingPct: number
        usedPct: number
        tone: 'ok' | 'warn' | 'danger'
        resetsAt: number
        countdown: string | null
      }> = []
      const pushWin = (key: string, win: RateLimitWindow | undefined) => {
        if (!win) return
        const { remainingPct } = formatQuotaWindowPercentages(win.usedPercent)
        const rawUsedPct = formatRawQuotaUsedPercent(win.usedPercent)
        const tone = evaluateQuotaWindowTone(win.usedPercent, hasSpendControlAlert)
        list.push({
          key,
          label: formatCompactQuotaWindowLabel(win.windowDurationMins),
          remainingPct,
          usedPct: rawUsedPct,
          tone,
          resetsAt: win.resetsAt,
          countdown: formatResetCountdown(win.resetsAt, effectiveNow)
        })
      }
      pushWin('primary', rateLimit?.primary)
      pushWin('secondary', rateLimit?.secondary)
      return list
    }, [rateLimit, effectiveNow, hasSpendControlAlert])

    const hasLowQuotaWarning = useMemo(() => isQuotaLowWatermark(rateLimit), [rateLimit])

    const quotaTooltip = useMemo(() => {
      if (quotaWindows.length === 0 && !hasSpendControlAlert) return ''
      const engineLabel =
        engine === 'codex' ? 'Codex' : engine === 'workbuddy' ? 'WorkBuddy' : 'Antigravity'
      const details = quotaWindows.map((w) => {
        const resetPart =
          w.resetsAt > 0
            ? ` · 重置 ${formatResetTime(w.resetsAt)}${w.countdown ? `（${w.countdown}）` : ''}`
            : ''
        return `${w.label} 剩余 ${w.remainingPct}%（已用 ${w.usedPct}%${resetPart}）`
      })
      const alerts: string[] = []
      if (rateLimit?.spendControlReached === true) alerts.push('已达消费限额')
      if (rateLimit?.ordinaryUsageAllowed === false) alerts.push('常规额度受限')
      if (alerts.length === 0 && hasSpendControlAlert) alerts.push('已达分组消费限额')
      const groupLines =
        rateLimit?.groups && rateLimit.groups.length > 1
          ? buildQuotaGroupSummaryLines(rateLimit, effectiveNow)
          : []
      const summaryLine = [...details, ...alerts].join(' · ')
      const head = summaryLine ? `${engineLabel} 配额：${summaryLine}` : `${engineLabel} 配额`
      const body = groupLines.length > 0 ? `\n${groupLines.join('\n')}` : ''
      return `${head}${body}${onOpenGlobalUsage ? '\n（点击查看用量与配额）' : ''}`
    }, [quotaWindows, hasSpendControlAlert, rateLimit, engine, effectiveNow, onOpenGlobalUsage])

    const speedTone =
      snapshot.mode === 'live'
        ? 'live'
        : snapshot.mode === 'waiting-first-token' ||
            snapshot.mode === 'tool-paused' ||
            snapshot.mode === 'paused'
          ? 'waiting'
          : snapshot.mode === 'completed'
            ? 'completed'
            : 'empty'

    const speedNumber = useMemo(() => {
      if (snapshot.mode === 'waiting-first-token') return '—'
      return formatTokenSpeedNumber(snapshot.tokensPerSec, snapshot.estimated)
    }, [snapshot.mode, snapshot.tokensPerSec, snapshot.estimated])

    const speedTooltip = useMemo(() => {
      const parts: string[] = []
      if (snapshot.mode === 'live') {
        const basisLabel =
          snapshot.basis === 'model-elapsed'
            ? '按模型净耗时估算（含首字等待，已扣工具/审批）'
            : snapshot.basis === 'total-duration'
              ? '按当前累计耗时估算（含首字等待）'
              : '流式估算，回合结束后按模型上报精确修正'
        parts.push(
          snapshot.tokensPerSec != null
            ? `实时输出速度：${formatTokenSpeed(snapshot.tokensPerSec, snapshot.estimated)}（${basisLabel}）`
            : '正在接收流式输出，测算速度中…'
        )
      } else if (snapshot.mode === 'tool-paused') {
        const basisLabel =
          snapshot.basis === 'streaming'
            ? '按流式生成段测算'
            : '按模型净耗时测算（已扣工具/审批）'
        parts.push(
          snapshot.tokensPerSec != null
            ? `工具执行中（暂停计入生成耗时）· 当前速度：${formatTokenSpeed(snapshot.tokensPerSec, snapshot.estimated)}（${basisLabel}）`
            : '工具执行中，等待模型继续输出…'
        )
      } else if (snapshot.mode === 'paused') {
        const basisLabel =
          snapshot.basis === 'streaming'
            ? '按流式生成段测算'
            : '按模型净耗时测算'
        parts.push(
          snapshot.tokensPerSec != null
            ? `思考/等待续写中（暂停计入流式耗时）· 当前速度：${formatTokenSpeed(snapshot.tokensPerSec, snapshot.estimated)}（${basisLabel}）`
            : '思考/等待模型继续输出…'
        )
      } else if (snapshot.mode === 'waiting-first-token') {
        parts.push(
          snapshot.elapsedMs != null
            ? `等待首字输出（已等待 ${formatSpeedDuration(snapshot.elapsedMs)}）`
            : '等待首字输出…'
        )
        if (snapshot.lastTurnTokensPerSec != null) {
          parts.push(`上轮 ${formatTokenSpeed(snapshot.lastTurnTokensPerSec)}`)
        }
      } else if (snapshot.mode === 'completed') {
        const completedBasis =
          snapshot.basis === 'streaming'
            ? snapshot.estimated
              ? '流式估算'
              : '精确上报 · 流式耗时'
            : snapshot.basis === 'model-elapsed'
              ? snapshot.estimated
                ? '估算 · 扣工具/审批'
                : '精确上报 · 扣工具/审批'
              : snapshot.estimated
                ? '估算'
                : '精确上报'
        parts.push(
          `最近一轮输出速度：${formatTokenSpeed(snapshot.tokensPerSec, snapshot.estimated)}（${completedBasis}）`
        )
      } else {
        parts.push('暂无可用耗时记录，发送新消息后将实时测算 Token 输出速度')
      }
      if (snapshot.outputTokens != null && snapshot.outputTokens > 0) {
        parts.push(
          `本轮输出：${snapshot.estimated ? '约 ' : ''}${formatTokenExact(snapshot.outputTokens)} tokens`
        )
      } else if (snapshot.mode === 'empty' && totalOutputTokens > 0) {
        parts.push(`会话累计输出：${formatTokenExact(totalOutputTokens)} tokens`)
      }
      if (snapshot.ttftMs != null) {
        parts.push(`首字延迟 (TTFT)：${formatSpeedDuration(snapshot.ttftMs)}`)
      }
      if (
        snapshot.blockedWaitMs != null &&
        snapshot.blockedWaitMs >= 500 &&
        snapshot.modelElapsedMs != null &&
        snapshot.elapsedMs != null
      ) {
        parts.push(
          `模型耗时 ${formatSpeedDuration(snapshot.modelElapsedMs)} · 工具/等待 ${formatSpeedDuration(snapshot.blockedWaitMs)} / 总耗时 ${formatSpeedDuration(snapshot.elapsedMs)}`
        )
      } else if (
        snapshot.activeOutputMs != null &&
        snapshot.elapsedMs != null &&
        snapshot.elapsedMs > snapshot.activeOutputMs + 500
      ) {
        parts.push(
          `生成耗时 ${formatSpeedDuration(snapshot.activeOutputMs)} / 总耗时 ${formatSpeedDuration(snapshot.elapsedMs)}`
        )
      } else if (snapshot.elapsedMs != null && snapshot.mode !== 'waiting-first-token') {
        parts.push(`回合耗时：${formatSpeedDuration(snapshot.elapsedMs)}`)
      }
      if (snapshot.sessionAvgTokensPerSec != null && snapshot.completedTurnCount >= 2) {
        parts.push(
          `会话均速（${snapshot.completedTurnCount} 轮）：${formatTokenSpeed(snapshot.sessionAvgTokensPerSec)}`
        )
      }
      parts.push('点击查看速度走势图')
      return parts.join(' · ')
    }, [snapshot, totalOutputTokens])

    const stateLabel =
      snapshot.mode === 'waiting-first-token'
        ? '等待首字'
        : snapshot.mode === 'tool-paused'
          ? '工具执行中'
          : snapshot.mode === 'paused'
            ? '等待续写'
            : null

    const secondaryMetrics = useMemo(() => {
      const items: Array<{
        key: string
        label?: string
        value: string
        priority: 1 | 2 | 3
        tone?: 'waiting' | 'muted'
      }> = []

      if (snapshot.mode === 'waiting-first-token') {
        if (snapshot.lastTurnTokensPerSec != null) {
          items.push({
            key: 'last-turn',
            label: '上轮',
            value: `${formatTokenSpeedNumber(snapshot.lastTurnTokensPerSec)}/s`,
            priority: 1
          })
        } else {
          items.push({ key: 'trend', value: '速度趋势', priority: 1, tone: 'muted' })
        }
        return items
      }

      if (
        snapshot.mode === 'live' ||
        snapshot.mode === 'tool-paused' ||
        snapshot.mode === 'paused' ||
        snapshot.mode === 'completed'
      ) {
        if (snapshot.outputTokens != null && snapshot.outputTokens > 0) {
          items.push({
            key: 'output',
            label: '输出',
            value: `${snapshot.estimated ? '~' : ''}${formatTokenCompact(snapshot.outputTokens)}`,
            priority: 1
          })
        }
        if (snapshot.ttftMs != null) {
          items.push({
            key: 'ttft',
            label: '首字',
            value: formatSpeedDuration(snapshot.ttftMs),
            priority: 2
          })
        }
        if (
          snapshot.mode === 'completed' &&
          snapshot.sessionAvgTokensPerSec != null &&
          snapshot.completedTurnCount >= 2
        ) {
          items.push({
            key: 'avg',
            label: '均速',
            value: `${formatTokenSpeedNumber(snapshot.sessionAvgTokensPerSec)}/s`,
            priority: 3
          })
        }
        if (items.length === 0) {
          items.push({ key: 'trend', value: '速度趋势', priority: 1, tone: 'muted' })
        }
        return items
      }

      if (totalOutputTokens > 0) {
        items.push({
          key: 'total-output',
          label: '累计输出',
          value: formatTokenCompact(totalOutputTokens),
          priority: 1
        })
      } else {
        items.push({
          key: 'trend-empty',
          value: '速度趋势',
          priority: 1,
          tone: 'muted'
        })
      }
      return items
    }, [snapshot, totalOutputTokens])

    const quotaContent = (
      <>
        <span className={`composer-telemetry-dot engine-${engine}`} aria-hidden="true" />
        {quotaWindows.map((win) => (
          <span key={win.key} className="composer-telemetry-window">
            <span className="composer-telemetry-window-label">{win.label}</span>
            <span className={`composer-telemetry-window-pct tone-${win.tone}`}>
              {win.remainingPct}%
            </span>
          </span>
        ))}
        {hasSpendControlAlert && (
          <span className="composer-telemetry-alert">
            {rateLimit?.spendControlReached === true ? '消费限额' : '额度受限'}
          </span>
        )}
      </>
    )

    return (
      <div className="composer-speed-row">
        <div className={`composer-telemetry-pill tone-${speedTone}`}>
          <button
            type="button"
            className={`composer-telemetry-speed tone-${speedTone}${speedPopoverOpen ? ' is-open' : ''}`}
            title={speedTooltip}
            aria-label={speedTooltip}
            aria-expanded={speedPopoverOpen}
            onClick={onToggleSpeedPopover}
          >
            <svg
              className={`composer-speed-ring tone-${speedTone}${isSending ? ' is-spinning' : ''}`}
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <circle
                cx="8"
                cy="8"
                r="5.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeDasharray="2.45 1.87"
              />
            </svg>
            <span className="composer-telemetry-speed-readout">
              <span className="composer-telemetry-speed-val">{speedNumber}</span>
              <span className="composer-telemetry-speed-unit">tok/s</span>
            </span>
            {stateLabel && (
              <span className={`composer-telemetry-state tone-${speedTone}`}>{stateLabel}</span>
            )}
            <SpeedMiniSparkBars
              series={inlineSeries}
              tone={speedTone}
              isWaitingFirstToken={snapshot.mode === 'waiting-first-token'}
            />
          </button>

          <div className="composer-telemetry-right">
            {secondaryMetrics.length > 0 && (
              <button
                type="button"
                className={`composer-telemetry-metrics${speedPopoverOpen ? ' is-open' : ''}`}
                title={speedTooltip}
                aria-label="展开速度走势图"
                aria-expanded={speedPopoverOpen}
                onClick={onToggleSpeedPopover}
              >
                {secondaryMetrics.map((item) => (
                  <span
                    key={item.key}
                    className={`composer-telemetry-metric-item is-priority-${item.priority}${
                      item.tone ? ` tone-${item.tone}` : ''
                    }`}
                  >
                    {item.label && (
                      <span className="composer-telemetry-metric-label">{item.label}</span>
                    )}
                    <span className="composer-telemetry-metric-val">{item.value}</span>
                  </span>
                ))}
                <ChevronUp
                  size={11}
                  strokeWidth={2}
                  className={`composer-telemetry-chevron${speedPopoverOpen ? ' is-open' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}

            {contextMetrics && onToggleContextPopover && (
              <>
                {secondaryMetrics.length > 0 && (
                  <span className="composer-telemetry-divider composer-telemetry-divider-metrics" aria-hidden="true" />
                )}
                <ComposerContextCapIndicator
                  contextMetrics={contextMetrics}
                  contextPopoverOpen={contextPopoverOpen}
                  onToggleContextPopover={onToggleContextPopover}
                  onCompactContext={onCompactContext}
                  isSending={isSending}
                  isCompacting={isCompacting}
                />
              </>
            )}

            {(quotaWindows.length > 0 || hasSpendControlAlert) && (
              <>
                <span className="composer-telemetry-divider" aria-hidden="true" />
                {onOpenGlobalUsage ? (
                  <button
                    type="button"
                    className={`composer-telemetry-quota${hasLowQuotaWarning ? ' is-low-quota' : ''}`}
                    title={quotaTooltip}
                    aria-label={quotaTooltip}
                    onClick={onOpenGlobalUsage}
                  >
                    {quotaContent}
                  </button>
                ) : (
                  <span
                    className={`composer-telemetry-quota is-static${hasLowQuotaWarning ? ' is-low-quota' : ''}`}
                    title={quotaTooltip}
                  >
                    {quotaContent}
                  </span>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    )
  }
)
ComposerTokenSpeedCap.displayName = 'ComposerTokenSpeedCap'

export interface ComposerContextCapProps {
  engine: EngineId
  hostContext?: ComposerHostContext | null
  project?: Project | null
  resolvedVcsBranch: string | null
  vcsDirtyCount: number
  rateLimit?: RateLimitInfo | null
  contextMetrics?: ComposerContextViewModel
  contextPopoverOpen?: boolean
  onToggleContextPopover?: () => void
  onCompactContext?: () => void | Promise<void>
  isSending?: boolean
  isCompacting?: boolean
  onOpenRemoteHost?: () => void
  onCopyProjectPath?: () => void | Promise<void>
  onOpenVcsPanel?: () => void
  onOpenGlobalUsage?: () => void
}

export const ComposerContextCap: React.FC<ComposerContextCapProps> = ({
  engine,
  hostContext,
  project,
  resolvedVcsBranch,
  vcsDirtyCount,
  rateLimit,
  contextMetrics,
  contextPopoverOpen = false,
  onToggleContextPopover,
  onCompactContext,
  isSending = false,
  isCompacting = false,
  onOpenRemoteHost,
  onCopyProjectPath,
  onOpenVcsPanel,
  onOpenGlobalUsage
}) => {
  const hasQuota = Boolean(
    rateLimit &&
      (rateLimit.primary ||
        rateLimit.secondary ||
        rateLimit.spendControlReached === true ||
        rateLimit.ordinaryUsageAllowed === false ||
        Boolean(rateLimit.groups?.some((g) => g.spendControlReached === true)))
  )
  const showContextIndicator = Boolean(contextMetrics && onToggleContextPopover)

  return (
    <>
      {hostContext &&
        (onOpenRemoteHost ? (
          <button
            type="button"
            className={`composer-cap-item composer-cap-host tone-${hostContext.tone}`}
            title={
              hostContext.isRemote
                ? `当前已连接远程主机：${hostContext.label}（点击切换或管理远程连接）`
                : '当前运行在本机（点击连接远程主机）'
            }
            aria-label={
              hostContext.isRemote
                ? `当前执行主机：${hostContext.label}，点击切换`
                : '当前执行主机：本机，点击连接远程主机'
            }
            onClick={onOpenRemoteHost}
          >
            {hostContext.isRemote ? (
              <>
                <span className={`statusbar-dot tone-${hostContext.tone}`} aria-hidden="true" />
                <Radio size={11} strokeWidth={2} />
              </>
            ) : (
              <Monitor size={12} strokeWidth={1.85} />
            )}
            <span className="ellipsis">{hostContext.label}</span>
            <ChevronDown size={11} className="composer-cap-chevron" aria-hidden="true" />
          </button>
        ) : (
          <span
            className={`composer-cap-item composer-cap-host is-static tone-${hostContext.tone}`}
            title={`当前执行主机：${hostContext.label}`}
          >
            {hostContext.isRemote ? (
              <>
                <span className={`statusbar-dot tone-${hostContext.tone}`} aria-hidden="true" />
                <Radio size={11} strokeWidth={2} />
              </>
            ) : (
              <Monitor size={12} strokeWidth={1.85} />
            )}
            <span className="ellipsis">{hostContext.label}</span>
          </span>
        ))}

      {project && (
        <button
          type="button"
          className="composer-cap-item composer-cap-project"
          title={`点击复制项目路径：${project.rootPath}`}
          aria-label={`复制项目路径：${project.name}`}
          onClick={() => void onCopyProjectPath?.()}
        >
          <Folder size={12} strokeWidth={1.85} />
          <span className="ellipsis">{project.name}</span>
        </button>
      )}

      {project &&
        project.vcsType !== 'none' &&
        (() => {
          const vcsLabel = project.vcsType.toUpperCase()
          const displayLabel = resolvedVcsBranch || vcsLabel
          const branchDetail = resolvedVcsBranch ? `${vcsLabel} (${resolvedVcsBranch})` : vcsLabel
          return (
            <button
              type="button"
              className={`composer-cap-item composer-cap-vcs vcs-${project.vcsType}${
                vcsDirtyCount > 0 ? ' is-dirty' : ''
              }`}
              title={
                vcsDirtyCount > 0
                  ? `${branchDetail} · ${vcsDirtyCount} 项未提交变更（点击在右侧工作台查看）`
                  : `${branchDetail} 版本控制（点击在右侧工作台打开）`
              }
              aria-label={
                resolvedVcsBranch
                  ? `打开 ${vcsLabel} 变更面板（当前分支：${resolvedVcsBranch}）`
                  : `打开 ${vcsLabel} 变更面板`
              }
              onClick={() => onOpenVcsPanel?.()}
            >
              <GitBranch size={11} strokeWidth={2} />
              <span className="ellipsis">{displayLabel}</span>
              {vcsDirtyCount > 0 && (
                <span className="composer-cap-dirty-count">{vcsDirtyCount}</span>
              )}
            </button>
          )
        })()}

      {(showContextIndicator || hasQuota) && (
        <div className="composer-cap-right">
          {showContextIndicator && contextMetrics && onToggleContextPopover && (
            <ComposerContextCapIndicator
              contextMetrics={contextMetrics}
              contextPopoverOpen={contextPopoverOpen}
              onToggleContextPopover={onToggleContextPopover}
              onCompactContext={onCompactContext}
              isSending={isSending}
              isCompacting={isCompacting}
            />
          )}

          {showContextIndicator && hasQuota && (
            <span className="composer-telemetry-divider" aria-hidden="true" />
          )}

          {hasQuota &&
            rateLimit &&
            (() => {
              const spendAlert =
                rateLimit.spendControlReached === true ||
                rateLimit.ordinaryUsageAllowed === false ||
                Boolean(rateLimit.groups?.some((g) => g.spendControlReached === true))
              const emptyWins = [
                { key: 'primary', win: rateLimit.primary },
                { key: 'secondary', win: rateLimit.secondary }
              ]
                .filter((x): x is { key: string; win: RateLimitWindow } => Boolean(x.win))
                .map(({ key, win }) => {
                  const { usedPct, remainingPct } = formatQuotaWindowPercentages(win.usedPercent)
                  return {
                    key,
                    label: formatCompactQuotaWindowLabel(win.windowDurationMins),
                    usedPct,
                    remainingPct,
                    tone: evaluateQuotaWindowTone(win.usedPercent, spendAlert),
                    resetsAt: win.resetsAt,
                    countdown: formatResetCountdown(win.resetsAt)
                  }
                })
              const lowWarn = isQuotaLowWatermark(rateLimit)
              const groupLines =
                rateLimit.groups && rateLimit.groups.length > 1
                  ? buildQuotaGroupSummaryLines(rateLimit)
                  : []
              const engineLabel =
        engine === 'codex' ? 'Codex' : engine === 'workbuddy' ? 'WorkBuddy' : 'Antigravity'
              const tipParts = emptyWins.map(
                (w) =>
                  `${w.label} 剩余 ${w.remainingPct}%（已用 ${w.usedPct}%${
                    w.resetsAt > 0
                      ? ` · 重置 ${formatResetTime(w.resetsAt)}${w.countdown ? `（${w.countdown}）` : ''}`
                      : ''
                  }）`
              )
              if (rateLimit.spendControlReached === true) tipParts.push('已达消费限额')
              if (rateLimit.ordinaryUsageAllowed === false) tipParts.push('常规额度受限')
              if (
                spendAlert &&
                rateLimit.spendControlReached !== true &&
                rateLimit.ordinaryUsageAllowed !== false
              ) {
                tipParts.push('已达分组消费限额')
              }
              const headLine =
                tipParts.length > 0 ? `${engineLabel} 配额：${tipParts.join(' · ')}` : `${engineLabel} 配额`
              const tip = `${headLine}${
                groupLines.length > 0 ? `\n${groupLines.join('\n')}` : ''
              }${onOpenGlobalUsage ? '\n（点击查看用量与配额）' : ''}`
              const inner = (
                <>
                  <span className={`composer-telemetry-dot engine-${engine}`} aria-hidden="true" />
                  {emptyWins.map((w) => (
                    <span key={w.key} className="composer-telemetry-window">
                      <span className="composer-telemetry-window-label">{w.label}</span>
                      <span className={`composer-telemetry-window-pct tone-${w.tone}`}>
                        {w.remainingPct}%
                      </span>
                    </span>
                  ))}
                  {spendAlert && (
                    <span className="composer-telemetry-alert">
                      {rateLimit.spendControlReached === true ? '消费限额' : '额度受限'}
                    </span>
                  )}
                </>
              )
              return onOpenGlobalUsage ? (
                <button
                  type="button"
                  className={`composer-telemetry-quota composer-cap-quota${lowWarn ? ' is-low-quota' : ''}`}
                  title={tip}
                  aria-label={tip}
                  onClick={onOpenGlobalUsage}
                >
                  {inner}
                </button>
              ) : (
                <span
                  className={`composer-telemetry-quota composer-cap-quota is-static${lowWarn ? ' is-low-quota' : ''}`}
                  title={tip}
                >
                  {inner}
                </span>
              )
            })()}
        </div>
      )}
    </>
  )
}

export interface ComposerContextPopoverProps {
  metrics: ComposerContextViewModel
  isSending: boolean
  isCompacting: boolean
  onClose: () => void
  onAnalyzeContextInSideChat?: () => void
  onCompactContext?: () => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onOpenContextSettings?: () => void
  onOpenGlobalUsage?: () => void
}

export const ComposerContextPopover: React.FC<ComposerContextPopoverProps> = ({
  metrics,
  isSending,
  isCompacting,
  onClose,
  onAnalyzeContextInSideChat,
  onCompactContext,
  onOpenSwitchEngine,
  onOpenContextSettings,
  onOpenGlobalUsage
}) => {
  const {
    isContextStale,
    ctxUsed,
    ctxWindow,
    effectiveCompact,
    contextBreakdown,
    hasKnownWindow,
    contextRatio,
    contextPct,
    contextRemaining,
    compactThresholdRatio,
    warnThresholdRatio,
    contextSeverity,
    compactTriggerSummary,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    uncachedInputTokens,
    visibleOutputTokens,
    cacheHitPctLabel
  } = metrics

  return (
    <div className="composer-context-popover" role="dialog" aria-label="当前会话上下文与用量">
      <div className="ctx-pop-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong>上下文与用量拆解</strong>
          <span className="badge" style={{ fontSize: 10 }}>
            {contextBreakdown.cumulative.turnCount} 轮
          </span>
        </div>
        <button type="button" className="icon-btn icon-btn-sm" title="关闭" onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {/* Dimension 1: Current Single-Turn Context Window */}
      <div className="ctx-pop-section">
        <div className="ctx-pop-dim-head">
          <span className="ctx-pop-dim-tag is-window">单轮实时窗口</span>
          <span className="ctx-pop-dim-note">当前一次请求所占模型窗口</span>
        </div>
        <div className="ctx-pop-limit-row">
          <span className="ctx-pop-label">模型上下文窗口</span>
          <span
            className={`ctx-pop-value ${contextSeverity}`}
            title={
              !isContextStale && hasKnownWindow && ctxUsed !== null
                ? `精确值：${formatTokenExact(ctxUsed)} / ${formatTokenExact(ctxWindow)} tokens`
                : !isContextStale && ctxUsed && ctxUsed > 0
                  ? `精确值：${formatTokenExact(ctxUsed)} tokens`
                  : undefined
            }
          >
            {isContextStale
              ? '已压缩（下轮对话后更新）'
              : hasKnownWindow
                ? `${formatTokenCompact(ctxUsed)} / ${formatContextWindow(ctxWindow)} (${contextPct}%)`
                : ctxUsed && ctxUsed > 0
                  ? `${formatTokenCompact(ctxUsed)} tokens`
                  : '首轮响应后自动上报'}
          </span>
        </div>

        <div className="ctx-pop-track">
          <div
            className={`ctx-pop-fill ${contextSeverity}`}
            style={{ width: `${Math.min(100, Math.max(0, contextRatio * 100))}%` }}
          />
          {warnThresholdRatio !== null && (
            <span
              className="ctx-pop-threshold is-warn"
              style={{ left: `${Math.round(warnThresholdRatio * 100)}%` }}
              title={
                contextBreakdown.window.warnThresholdTokens !== null
                  ? `提醒阈值：${formatTokenCompact(contextBreakdown.window.warnThresholdTokens)} (${Math.round(warnThresholdRatio * 100)}%)`
                  : undefined
              }
            />
          )}
          {compactThresholdRatio !== null && (
            <span
              className="ctx-pop-threshold is-compact"
              style={{ left: `${Math.round(compactThresholdRatio * 100)}%` }}
              title={compactTriggerSummary.tooltip}
            />
          )}
        </div>

        <div className="ctx-pop-subrow">
          <span
            title={
              !isContextStale && contextRemaining !== null
                ? `精确剩余：${formatTokenExact(contextRemaining)} tokens`
                : undefined
            }
          >
            {isContextStale
              ? '已创建 Checkpoint，下轮对话后更新最新窗口占用'
              : contextRemaining !== null
                ? `窗口余量 ${formatTokenCompact(contextRemaining)}`
                : '尚未获取到模型窗口上限'}
          </span>
          <span title={compactTriggerSummary.tooltip}>{compactTriggerSummary.label}</span>
        </div>

        {!isContextStale &&
          (contextBreakdown.window.warnThresholdTokens !== null ||
            contextBreakdown.window.compactThresholdTokens !== null) && (
            <div className="ctx-pop-headroom-grid">
              {contextBreakdown.window.warnThresholdTokens !== null && (
                <div
                  className={`ctx-pop-headroom-item${contextBreakdown.window.warnReached ? ' is-reached' : ''}`}
                  title={`提醒阈值：${formatTokenExact(contextBreakdown.window.warnThresholdTokens)} tokens`}
                >
                  <span className="ctx-pop-headroom-label">距提醒阈值</span>
                  <strong>
                    {contextBreakdown.window.warnReached
                      ? '已触达提醒'
                      : contextBreakdown.window.tokensUntilWarn !== null
                        ? `余 ${formatTokenCompact(contextBreakdown.window.tokensUntilWarn)}`
                        : formatTokenCompact(contextBreakdown.window.warnThresholdTokens)}
                  </strong>
                </div>
              )}
              <div
                className={`ctx-pop-headroom-item${contextBreakdown.window.compactReached ? ' is-reached is-danger' : ''}`}
                title={
                  contextBreakdown.window.compactThresholdTokens !== null
                    ? `自动压缩触发点：${formatTokenExact(contextBreakdown.window.compactThresholdTokens)} tokens`
                    : compactTriggerSummary.tooltip
                }
              >
                <span className="ctx-pop-headroom-label">距自动压缩</span>
                <strong>
                  {!effectiveCompact.enabled
                    ? '已关闭'
                    : contextBreakdown.window.compactThresholdTokens === null
                      ? '待上报上限'
                      : contextBreakdown.window.compactReached
                        ? '已达触发点'
                        : contextBreakdown.window.tokensUntilCompact !== null
                          ? `余 ${formatTokenCompact(contextBreakdown.window.tokensUntilCompact)}`
                          : formatTokenCompact(contextBreakdown.window.compactThresholdTokens)}
                </strong>
              </div>
            </div>
          )}
      </div>

      {/* Dimension 2: Cumulative Session Billing (Stacked Bars) */}
      <div className="ctx-pop-usage">
        <div className="ctx-pop-dim-head">
          <span className="ctx-pop-dim-tag is-cumulative">全会话累计计费</span>
          <span className="ctx-pop-dim-note">跨轮累加账本 · 不等同当前窗口</span>
        </div>
        <div className="ctx-pop-usage-summary">
          <div
            className="ctx-pop-usage-total"
            title={`精确总计：${formatTokenExact(totalTokens)} tokens（输入 ${formatTokenExact(inputTokens)} + 输出 ${formatTokenExact(outputTokens)}）`}
          >
            <span className="ctx-pop-usage-label">累计总量</span>
            <strong>{formatTokenCompact(totalTokens)}</strong>
          </div>
          <div
            className="ctx-pop-usage-cache"
            title={`缓存命中率：${formatPercent(contextBreakdown.cumulative.cacheHitRate, 1)}（缓存读取 ${formatTokenExact(cachedReadTokens)} / 总输入 ${formatTokenExact(inputTokens)}）`}
          >
            <span className="ctx-pop-usage-label">缓存命中</span>
            <strong className={cachedReadTokens > 0 ? 'is-hit' : undefined}>
              {cacheHitPctLabel}
            </strong>
          </div>
        </div>

        {/* Cumulative Input Stacked Bar */}
        <div
          className="ctx-stacked-group"
          title={`累计输入：${formatTokenExact(inputTokens)} tokens（缓存读取 ${formatTokenExact(cachedReadTokens)} · 缓存写入 ${formatTokenExact(cachedWriteTokens)} · 新增未命中 ${formatTokenExact(uncachedInputTokens)}）`}
        >
          <div className="ctx-pop-usage-row">
            <div className="ctx-pop-usage-main">
              <span className="ctx-pop-usage-label">累计输入</span>
              <strong>{formatTokenCompact(inputTokens)}</strong>
            </div>
            <span className="ctx-pop-usage-detail">
              缓存读 {formatTokenCompact(cachedReadTokens)} · 写{' '}
              {formatTokenCompact(cachedWriteTokens)} · 新增{' '}
              {formatTokenCompact(uncachedInputTokens)}
            </span>
          </div>
          <div className="ctx-stacked-bar" aria-label="累计输入 Token 构成">
            {contextBreakdown.cumulative.inputSegments.map((seg) =>
              seg.percent > 0 ? (
                <span
                  key={seg.key}
                  className={`ctx-stacked-seg seg-${seg.key}`}
                  style={{ width: `${seg.percent}%` }}
                  title={`${seg.label}：${formatTokenExact(seg.tokens)} (${seg.percent}%)`}
                />
              ) : null
            )}
          </div>
          <div className="ctx-stacked-legend">
            {contextBreakdown.cumulative.inputSegments.map((seg) => (
              <span key={seg.key} className="ctx-stacked-legend-item">
                <span className={`ctx-stacked-dot seg-${seg.key}`} aria-hidden="true" />
                <span>
                  {seg.label} {seg.percent > 0 ? `${seg.percent}%` : '0%'}
                </span>
              </span>
            ))}
          </div>
        </div>

        {/* Cumulative Output Stacked Bar */}
        <div
          className="ctx-stacked-group"
          title={`累计输出：${formatTokenExact(outputTokens)} tokens（正文 ${formatTokenExact(visibleOutputTokens)} · 推理 ${formatTokenExact(reasoningTokens)}）`}
        >
          <div className="ctx-pop-usage-row">
            <div className="ctx-pop-usage-main">
              <span className="ctx-pop-usage-label">累计输出</span>
              <strong>{formatTokenCompact(outputTokens)}</strong>
            </div>
            <span className="ctx-pop-usage-detail">
              正文 {formatTokenCompact(visibleOutputTokens)} · 推理{' '}
              {formatTokenCompact(reasoningTokens)}
            </span>
          </div>
          <div className="ctx-stacked-bar" aria-label="累计输出 Token 构成">
            {contextBreakdown.cumulative.outputSegments.map((seg) =>
              seg.percent > 0 ? (
                <span
                  key={seg.key}
                  className={`ctx-stacked-seg seg-${seg.key}`}
                  style={{ width: `${seg.percent}%` }}
                  title={`${seg.label}：${formatTokenExact(seg.tokens)} (${seg.percent}%)`}
                />
              ) : null
            )}
          </div>
          <div className="ctx-stacked-legend">
            {contextBreakdown.cumulative.outputSegments.map((seg) => (
              <span key={seg.key} className="ctx-stacked-legend-item">
                <span className={`ctx-stacked-dot seg-${seg.key}`} aria-hidden="true" />
                <span>
                  {seg.label} {seg.percent > 0 ? `${seg.percent}%` : '0%'}
                </span>
              </span>
            ))}
          </div>
        </div>
      </div>

      {onAnalyzeContextInSideChat && (
        <button
          type="button"
          className="ctx-pop-slim-btn"
          title="携带当前双维度真实数据摘要自动开启只读侧聊，分析上下文增长原因并给出瘦身或压缩建议"
          onClick={() => {
            onClose()
            onAnalyzeContextInSideChat()
          }}
        >
          <MessagesSquare size={12} />
          <span>在侧聊中分析上下文瘦身建议</span>
          <span className="ctx-pop-slim-badge">只读</span>
        </button>
      )}

      <div className="ctx-pop-actions">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {onCompactContext && (
            <button
              type="button"
              className={contextSeverity !== 'normal' ? 'primary' : ''}
              disabled={isSending || isCompacting}
              title={
                isCompacting
                  ? '正在压缩上下文并生成 Checkpoint…'
                  : '生成 Checkpoint 并压缩当前会话上下文 (/compact)'
              }
              onClick={() => {
                onClose()
                void onCompactContext()
              }}
            >
              {isCompacting ? <Loader2 size={12} className="spin" /> : <Minimize2 size={12} />}
              {isCompacting ? '压缩中…' : '压缩上下文'}
            </button>
          )}
          {onOpenSwitchEngine && (
            <button
              type="button"
              disabled={isSending || isCompacting}
              title="生成交接包并切换到另一引擎继续 (/switch)"
              onClick={() => {
                onClose()
                onOpenSwitchEngine()
              }}
            >
              <ArrowLeftRight size={12} />
              切引擎续接
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {onOpenContextSettings && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                onClose()
                onOpenContextSettings()
              }}
            >
              <SlidersHorizontal size={12} />
              阈值设置
            </button>
          )}
          {onOpenGlobalUsage && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                onClose()
                onOpenGlobalUsage()
              }}
            >
              <BarChart3 size={12} />
              全局账本
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
