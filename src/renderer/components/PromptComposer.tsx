import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '../stores/chatStore'
import {
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  ArrowUp,
  BarChart3,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  Download,
  FileCode2,
  Flame,
  Folder,
  GitBranch,
  Hand,
  ImagePlus,
  ListChecks,
  ListPlus,
  Loader2,
  Lock,
  MessagesSquare,
  Minimize2,
  Monitor,
  Paperclip,
  Pencil,
  Pin,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
  Zap
} from 'lucide-react'
import type {
  EngineId,
  ModelOption,
  RateLimitInfo,
  RateLimitWindow,
  ReasoningSummaryLevel,
  UnifiedMode
} from '@shared/events'
import type {
  AutoCompactConfig,
  ChatMessage,
  ComposerCommandEntry,
  FileSearchMatch,
  PinnedSkillBinding,
  Project,
  Session,
  SessionUsageSummary,
  StagedAttachment
} from '@shared/types'
import { pushToast } from '../stores/toastStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { getLocalPathForFile, transport } from '../transport/ElectronIpcTransport'
import { useComposerCatalog } from '../hooks/useComposerCatalog'
import { copyImageToClipboard } from '../utils/clipboard'
import {
  classifyComposerDragTransfer,
  insertTextAtDraftSelection,
  normalizeDraggedFileHrefToReference,
  parseChatDraggedFilePayload,
  parseChatDraggedTextPayload,
  PATCHBAY_CHAT_FILE_MIME,
  PATCHBAY_CHAT_TEXT_MIME,
  shouldResolveDraggedFileInWorkspace,
  type ComposerDragOverlayMode
} from '../utils/chatDragHelpers'
import {
  buildQuotePreview,
  formatQuoteRoleLabel,
  type ChatQuoteItem
} from '../utils/chatSelectionHelpers'
import {
  buildPinnedSkillBinding,
  formatPinnedSkillCommand
} from '../utils/collaborationModes'
import {
  computeSessionContextBreakdown,
  resolveEffectiveAutoCompactPolicy
} from '../utils/contextBreakdownHelpers'
import {
  applyComposerTokenReplacement,
  buildAtMentionItems,
  buildSkillPaletteItems,
  buildSlashPaletteItems,
  detectComposerToken,
  normalizeTextareaLineEndings,
  prepareTriggerInsertion,
  type AtMentionItem,
  type ComposerActiveToken,
  type ComposerTriggerKind,
  type SlashPaletteItem
} from '../utils/composerCompletionHelpers'
import { tokenizePromptText } from '../utils/promptTokenHighlight'
import {
  appendFileReferencesToDraft,
  extractReferencedFiles,
  findFirstEnabledIndex,
  findNextEnabledIndex,
  formatHandoffBytes,
  MAX_IMAGE_ATTACHMENT_BYTES,
  partitionComposerIncomingFiles,
  removeReferencedFileFromText,
  removeSlashTokenFromText,
  resolveComposerEnterAction,
  resolveHistoryNavigation,
  shouldHideAttachmentChipName,
  shouldHighlightCompactAndSend
} from '../utils/composerHelpers'
import { formatEffortLabel } from '@shared/modelSpec'
import {
  buildPromptStashPreview,
  MAX_STASH_ITEMS_PER_SESSION,
  type PromptStashItem
} from '../utils/promptStashStore'
import { pushModalEscape } from '../utils/modalEscapeStack'
import {
  buildQuotaGroupSummaryLines,
  evaluateQuotaWindowTone,
  formatContextWindow,
  formatPercent,
  formatQuotaWindowPercentages,
  formatResetCountdown,
  formatResetTime,
  formatTokenCompact,
  formatTokenExact,
  isQuotaLowWatermark
} from '../utils/usageReportHelpers'
import {
  COMPOSER_MODES,
  detectModelBrand,
  formatReasoningSummaryLabel,
  formatServiceTierLabel,
  getComposerModeMeta,
  isHighCostServiceTier,
  resolveModelDisplay,
  resolveModelServiceTiers,
  resolveSelectedModelOption
} from '../utils/composerPickerHelpers'
import {
  parseQueuedSlashCommand,
  type QueuedPromptItem,
  type QueuePauseState
} from '../utils/followUpQueueStore'
import { parseBtwCommand } from '../utils/sideChatStore'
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
} from '../utils/tokenSpeedHelpers'
import { ComposerCompletionPopup } from './ComposerCompletionPopup'
import { ComposerPlusMenu } from './ComposerPlusMenu'
import { ModalShell } from './ModalShell'
import { ModelBrandIcon, ModelPickerPopover } from './ModelPickerPopover'
import { ComposerSpeedPopover, SpeedMiniSparkBars } from './TokenSpeedChart'

const SEND_KEY_PREF_STORAGE = 'patchbay.composer.sendOnEnter'
const RUNNING_SEND_MODE_STORAGE = 'patchbay.composer.runningSendMode'

export type RunningSendMode = 'steer' | 'enqueue'

export interface SlashCommandItem {
  id: string
  command: string
  label: string
  description: string
  keywords: string[]
  disabled?: boolean
  action?: 'execute' | 'insert'
  insertText?: string
  badge?: string
  badgeTone?: 'info' | 'success' | 'neutral'
}

function splitRelPath(relPath: string): { fileName: string; dir: string } {
  const normalized = relPath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { fileName: normalized, dir: '' }
  return { fileName: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

function readSendOnEnterPref(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = window.localStorage.getItem(SEND_KEY_PREF_STORAGE)
    if (raw === null) return true
    return raw === '1'
  } catch {
    return true
  }
}

function readRunningSendModePref(): RunningSendMode {
  if (typeof window === 'undefined') return 'steer'
  try {
    const raw = window.localStorage.getItem(RUNNING_SEND_MODE_STORAGE)
    return raw === 'enqueue' ? 'enqueue' : 'steer'
  } catch {
    return 'steer'
  }
}

export interface SessionContextMetrics {
  contextUsed: number | null
  contextWindow: number | null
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

const EMPTY_COMPOSER_TABS: never[] = []
const EMPTY_COMPOSER_VCS_STATUS: never[] = []

const ComposerTokenSpeedCap: React.FC<{
  sessionId: string
  engine: EngineId
  isSending: boolean
  source?: ComposerTokenSpeedSource | null
  rateLimit?: RateLimitInfo | null
  totalOutputTokens: number
  speedPopoverOpen: boolean
  onToggleSpeedPopover: () => void
  onOpenGlobalUsage?: () => void
}> = React.memo(
  ({
    sessionId,
    engine,
    isSending,
    source,
    rateLimit,
    totalOutputTokens,
    speedPopoverOpen,
    onToggleSpeedPopover,
    onOpenGlobalUsage
  }) => {
    const storeLiveSpeed = useChatStore((s) => (isSending ? s.liveSpeedBySession[sessionId] : undefined))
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

    const effectiveNow = isSending ? nowTick : Date.now()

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
          live: source?.liveSpeed,
          lastCompleted: source?.lastCompletedSpeed,
          messages: source?.messages ?? [],
          now: effectiveNow,
          slotCount: INLINE_SPEED_BAR_COUNT,
          preferredView: 'auto'
        }),
      [
        snapshot,
        isSending,
        source?.liveSpeed,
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
      const { usedPct, remainingPct } = formatQuotaWindowPercentages(win.usedPercent)
      const tone = evaluateQuotaWindowTone(win.usedPercent, hasSpendControlAlert)
      list.push({
        key,
        label: formatCompactQuotaWindowLabel(win.windowDurationMins),
        remainingPct,
        usedPct,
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
    const engineLabel = engine === 'codex' ? 'Codex' : 'Antigravity'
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
      : snapshot.mode === 'waiting-first-token' || snapshot.mode === 'tool-paused'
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
          ? '按模型净耗时估算（已扣除工具/审批等待）'
          : snapshot.basis === 'total-duration'
            ? '按当前累计耗时估算'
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
          : '按模型净耗时测算（已扣除工具/审批）'
      parts.push(
        snapshot.tokensPerSec != null
          ? `工具执行中（暂停计入生成耗时）· 当前速度：${formatTokenSpeed(snapshot.tokensPerSec, snapshot.estimated)}（${basisLabel}）`
          : '工具执行中，等待模型继续输出…'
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

export interface PromptComposerProps {
  session: Session
  projectId: string | null
  project?: Project | null
  vcsBranch?: string | null
  vcsDirtyCount?: number
  hostContext?: ComposerHostContext | null
  hasConversation?: boolean
  tokenSpeedSource?: ComposerTokenSpeedSource | null
  rateLimit?: RateLimitInfo | null
  onOpenRemoteHost?: () => void
  onCopyProjectPath?: () => void | Promise<void>
  onOpenVcsPanel?: () => void
  value: string
  onChange: (next: string) => void
  attachments: StagedAttachment[]
  previewUrls: Record<string, string>
  stagingCount?: number
  onStageFiles: (files: File[]) => void
  onRemoveAttachment: (id: string) => void
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  quotes?: ChatQuoteItem[]
  onRemoveQuote?: (quoteId: string) => void
  onClearQuotes?: () => void
  diffReviewCommentCount?: number
  onInsertDiffReviewComments?: () => void
  onSendDiffReviewComments?: () => void
  history: string[]
  models: ModelOption[]
  modelsLoading?: boolean
  onRefreshModels?: () => void
  onEnsureModelsLoaded?: () => void
  sessionContext?: SessionContextMetrics
  isSending: boolean
  isCompacting?: boolean
  canExport?: boolean
  collaborationModeId?: string
  onCollaborationModeChange?: (modeId: string) => void
  pinnedSkill?: PinnedSkillBinding | null
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode?: boolean
  turboModeReason?: string | null
  onSend: () => void | Promise<void>
  onBtwSubmit?: () => void | Promise<void>
  onSendAndMoveOn?: () => void | Promise<void>
  onCompactAndSend?: () => void | Promise<void>
  isCompactAndSending?: boolean
  nextActionableLabel?: string | null
  onAbort: () => void | Promise<void>
  onForceStop?: () => void | Promise<void>
  onModeChange: (mode: UnifiedMode) => void | Promise<void>
  onModelChange: (model: string | null) => void | Promise<void>
  modelPendingNextTurn?: boolean
  serviceTier?: string | null
  reasoningSummary?: ReasoningSummaryLevel | null
  onServiceTierChange?: (serviceTier: string | null) => void | Promise<void>
  onReasoningSummaryChange?: (summary: ReasoningSummaryLevel | null) => void | Promise<void>
  canSwitchEngineDirectly?: boolean
  onSwitchEmptyEngine?: (engine: EngineId) => void | Promise<void>
  onCompactContext?: () => void | Promise<void>
  onOpenSwitchEngine?: () => void
  onOpenContextSettings?: () => void
  onOpenGlobalUsage?: () => void
  onAnalyzeContextInSideChat?: () => void
  onOpenFilePreview?: (relPath: string) => void
  onSlashCommand: (commandId: string) => void
  focusSignal?: number
  editResendState?: {
    messageId: string
    followingCount: number
    totalClearedCount: number
    previewText: string
  } | null
  onCancelEditResend?: () => void
  queuedItems?: QueuedPromptItem[]
  queuePaused?: QueuePauseState | null
  interruptingQueueItemId?: string | null
  supportsSteer?: boolean
  steeringInFlight?: boolean
  steeringQueueItemId?: string | null
  onSteer?: () => void | Promise<void>
  onSteerQueueItem?: (itemId: string) => void | Promise<void>
  onEnqueue?: () => void | Promise<void>
  onUpdateQueueItem?: (itemId: string, nextText: string) => void
  onUpdateQueueItemOptions?: (
    itemId: string,
    patch: { model?: string | null; thoughtLevel?: string | null }
  ) => void
  onRemoveQueueItem?: (itemId: string) => void
  onMoveQueueItem?: (fromIndex: number, toIndex: number) => void
  onClearQueue?: () => void
  onResumeQueue?: () => void | Promise<void>
  onInterruptAndSendQueueItem?: (itemId: string) => void | Promise<void>
  stashedItems?: PromptStashItem[]
  onStashDraft?: () => void
  onPopStashItem?: (itemId: string) => void
  onRemoveStashItem?: (itemId: string) => void
}

export const PromptComposer: React.FC<PromptComposerProps> = ({
  session,
  projectId,
  project = null,
  vcsBranch,
  vcsDirtyCount = 0,
  hostContext = null,
  hasConversation = false,
  tokenSpeedSource = null,
  rateLimit = null,
  onOpenRemoteHost,
  onCopyProjectPath,
  onOpenVcsPanel,
  value,
  onChange,
  attachments,
  previewUrls,
  stagingCount = 0,
  onStageFiles,
  onRemoveAttachment,
  onPaste,
  quotes = [],
  onRemoveQuote,
  onClearQuotes,
  diffReviewCommentCount = 0,
  onInsertDiffReviewComments,
  onSendDiffReviewComments,
  history,
  models,
  modelsLoading = false,
  onRefreshModels,
  onEnsureModelsLoaded,
  sessionContext,
  isSending,
  isCompacting = false,
  canExport = true,
  pinnedSkill = null,
  onPinnedSkillChange,
  canUseAutoMode,
  autoModeReason,
  canUseTurboMode = canUseAutoMode,
  turboModeReason = null,
  onSend,
  onBtwSubmit,
  onSendAndMoveOn,
  onCompactAndSend,
  isCompactAndSending = false,
  nextActionableLabel = null,
  onAbort,
  onForceStop,
  onModeChange,
  onModelChange,
  modelPendingNextTurn = false,
  serviceTier = null,
  reasoningSummary = null,
  onServiceTierChange,
  onReasoningSummaryChange,
  canSwitchEngineDirectly = false,
  onSwitchEmptyEngine,
  onCompactContext,
  onOpenSwitchEngine,
  onOpenContextSettings,
  onOpenGlobalUsage,
  onAnalyzeContextInSideChat,
  onOpenFilePreview,
  onSlashCommand,
  focusSignal,
  editResendState = null,
  onCancelEditResend,
  queuedItems = [],
  queuePaused = null,
  interruptingQueueItemId = null,
  supportsSteer = false,
  steeringInFlight = false,
  steeringQueueItemId = null,
  onSteer,
  onSteerQueueItem,
  onEnqueue,
  onUpdateQueueItem,
  onUpdateQueueItemOptions,
  onRemoveQueueItem,
  onMoveQueueItem,
  onClearQueue,
  onResumeQueue,
  onInterruptAndSendQueueItem,
  stashedItems = [],
  onStashDraft,
  onPopStashItem,
  onRemoveStashItem
}) => {
  const shellRef = useRef<HTMLDivElement | null>(null)
  const editorShellRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const backdropRef = useRef<HTMLDivElement | null>(null)
  const pendingCaretRef = useRef<{ pos: number; focus: boolean; expectedValue: string } | null>(
    null
  )
  const lastObservedEditorWidthRef = useRef<number>(-1)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const popupItemRefs = useRef<Array<HTMLDivElement | null>>([])
  const composingRef = useRef(false)
  const [isComposing, setIsComposing] = useState(false)
  const queueEditComposingRef = useRef(false)
  const atRequestSeqRef = useRef(0)
  const historyIdxRef = useRef<number>(-1)
  const savedDraftBeforeHistoryRef = useRef<string>('')
  const browsingHistoryUneditedRef = useRef<boolean>(false)

  const [sendOnEnter, setSendOnEnter] = useState<boolean>(readSendOnEnterPref)
  const [runningSendMode, setRunningSendMode] = useState<RunningSendMode>(readRunningSendModePref)
  const settingsSendOnEnter = useWorkspaceStore((s) => s.settings?.chatBehavior?.sendOnEnter)
  const promptTemplates = useWorkspaceStore((s) => s.settings?.promptTemplates)
  const openSettingsTab = useWorkspaceStore((s) => s.openSettingsTab)

  useEffect(() => {
    if (typeof settingsSendOnEnter !== 'boolean') return
    setSendOnEnter(settingsSendOnEnter)
    try {
      window.localStorage.setItem(SEND_KEY_PREF_STORAGE, settingsSendOnEnter ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [settingsSendOnEnter])
  const [activeToken, setActiveToken] = useState<ComposerActiveToken | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [atLoading, setAtLoading] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [dragOverlayMode, setDragOverlayMode] = useState<ComposerDragOverlayMode | null>(null)
  const isDragging = dragOverlayMode !== null
  const isInternalTextareaDragRef = useRef(false)
  const latestValueRef = useRef(value)
  latestValueRef.current = value
  const [aborting, setAborting] = useState(false)
  const [lightboxAttachmentId, setLightboxAttachmentId] = useState<string | null>(null)
  const [lightboxCopied, setLightboxCopied] = useState(false)
  const [openPopover, setOpenPopover] = useState<
    'plus' | 'engine' | 'model' | 'skills' | 'mode' | 'context' | 'speed' | 'send' | null
  >(null)
  const [skillQuery, setSkillQuery] = useState('')
  const skillSearchRef = useRef<HTMLInputElement>(null)
  const [modeHighlightIdx, setModeHighlightIdx] = useState(0)
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [editingQueueItemId, setEditingQueueItemId] = useState<string | null>(null)
  const [editingQueueText, setEditingQueueText] = useState('')
  const [modelEditingQueueItemId, setModelEditingQueueItemId] = useState<string | null>(null)
  const prevNonPlanModeRef = useRef<UnifiedMode>(
    session.mode === 'read-only' ? 'approve-edits' : session.mode
  )

  const plusPopoverOpen = openPopover === 'plus'
  const contextPopoverOpen = openPopover === 'context'
  const speedPopoverOpen = openPopover === 'speed'
  const enginePopoverOpen = openPopover === 'engine'
  const modelPopoverOpen = openPopover === 'model'
  const skillPopoverOpen = openPopover === 'skills'
  const modePopoverOpen = openPopover === 'mode'
  const sendPopoverOpen = openPopover === 'send'

  const toggleSpeedPopover = useCallback(() => {
    setActiveToken(null)
    setOpenPopover((cur) => (cur === 'speed' ? null : 'speed'))
  }, [])

  const {
    catalog: composerCatalog,
    loading: catalogLoading,
    refresh: refreshComposerCatalog
  } = useComposerCatalog(session.engine, projectId)

  const { projectTabs, vcsFiles, projectVcsBranch } = useWorkbenchStore(
    useShallow((s) => {
      const proj = projectId ? s.byProject[projectId] : undefined
      return {
        projectTabs: proj?.tabs ?? EMPTY_COMPOSER_TABS,
        vcsFiles: proj?.vcsStatus ?? EMPTY_COMPOSER_VCS_STATUS,
        projectVcsBranch: proj?.vcsBranch ?? null
      }
    })
  )
  const openTabPaths = useMemo(() => {
    if (projectTabs.length === 0) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const tab of projectTabs) {
      if ((tab.kind === 'preview' || tab.kind === 'diff') && tab.relPath && !seen.has(tab.relPath)) {
        seen.add(tab.relPath)
        out.push(tab.relPath)
      }
    }
    return out
  }, [projectTabs])
  const resolvedVcsBranch = vcsBranch ?? projectVcsBranch ?? null

  useEffect(() => {
    if (session.mode !== 'read-only') {
      prevNonPlanModeRef.current = session.mode
    }
  }, [session.mode])

  const modelDisplay = useMemo(
    () => resolveModelDisplay(session.model, models, session.engine),
    [session.model, models, session.engine]
  )
  const modelTriggerBrand = useMemo(
    () =>
      session.model
        ? detectModelBrand(session.model, modelDisplay.primary, session.engine)
        : 'default',
    [session.model, modelDisplay.primary, session.engine]
  )
  const modeMeta = useMemo(() => getComposerModeMeta(session.mode), [session.mode])

  const syncBackdropMetrics = useCallback(() => {
    const el = textareaRef.current
    const backdrop = backdropRef.current
    if (!el || !backdrop) return
    const scrollbarWidth = Math.max(0, el.offsetWidth - el.clientWidth)
    backdrop.style.right = `${scrollbarWidth}px`
  }, [])

  const syncBackdropScroll = useCallback(() => {
    const el = textareaRef.current
    const backdrop = backdropRef.current
    if (!el || !backdrop) return
    backdrop.scrollTop = el.scrollTop
    backdrop.scrollLeft = el.scrollLeft
  }, [])

  // Auto-resize textarea smoothly while locking backdrop width/scroll to exact textarea metrics
  const syncTextareaLayout = useCallback(
    (preserveScroll = true) => {
      const el = textareaRef.current
      if (!el) return
      const prevScrollTop = el.scrollTop
      const prevScrollLeft = el.scrollLeft
      el.style.height = 'auto'
      const rawScrollHeight = el.scrollHeight
      const paddedHeight = rawScrollHeight > 46 && rawScrollHeight < 240 ? rawScrollHeight + 1 : rawScrollHeight
      const nextHeight = Math.min(240, Math.max(46, paddedHeight))
      el.style.height = `${nextHeight}px`
      if (preserveScroll) {
        const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.scrollTop = Math.min(prevScrollTop, maxScrollTop)
        el.scrollLeft = prevScrollLeft
      }
      syncBackdropMetrics()
      syncBackdropScroll()
    },
    [syncBackdropMetrics, syncBackdropScroll]
  )

  const scheduleCaretRestore = useCallback(
    (pos: number, expectedValue: string, focus = true) => {
      const normalizedExpected = normalizeTextareaLineEndings(expectedValue)
      const el = textareaRef.current
      if (el && el.value === normalizedExpected) {
        pendingCaretRef.current = null
        syncTextareaLayout(false)
        if (focus && document.activeElement !== el) {
          el.focus()
        }
        const safePos = Math.max(0, Math.min(pos, el.value.length))
        el.setSelectionRange(safePos, safePos)
        syncBackdropMetrics()
        syncBackdropScroll()
        window.requestAnimationFrame(() => {
          syncBackdropMetrics()
          syncBackdropScroll()
        })
        return
      }
      pendingCaretRef.current = { pos, focus, expectedValue: normalizedExpected }
    },
    [syncTextareaLayout, syncBackdropMetrics, syncBackdropScroll]
  )

  useEffect(() => {
    const editorShell = editorShellRef.current
    if (!editorShell || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? editorShell.clientWidth)
      if (width === lastObservedEditorWidthRef.current) return
      lastObservedEditorWidthRef.current = width
      syncTextareaLayout(true)
    })
    observer.observe(editorShell)
    return () => observer.disconnect()
  }, [syncTextareaLayout])

  // Auto-focus composer on session switch or external focus signal (placing caret at end)
  useEffect(() => {
    pendingCaretRef.current = null
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
    setActiveToken(null)
    setOpenPopover(null)
    setAborting(false)
    setLightboxAttachmentId(null)
    setEditingQueueItemId(null)
    setEditingQueueText('')
    setModelEditingQueueItemId(null)
    const raf = window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const endPos = el.value.length
      el.setSelectionRange(endPos, endPos)
      syncTextareaLayout(false)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [session.id, focusSignal, syncTextareaLayout])

  // Reset inline queue editor / model picker if the edited item disappears (e.g. drained or removed)
  useEffect(() => {
    if (editingQueueItemId && !queuedItems.some((item) => item.id === editingQueueItemId)) {
      setEditingQueueItemId(null)
      setEditingQueueText('')
    }
    if (modelEditingQueueItemId && !queuedItems.some((item) => item.id === modelEditingQueueItemId)) {
      setModelEditingQueueItemId(null)
    }
  }, [editingQueueItemId, modelEditingQueueItemId, queuedItems])

  const startEditingQueueItem = useCallback((item: QueuedPromptItem) => {
    setQueueCollapsed(false)
    setEditingQueueItemId(item.id)
    setEditingQueueText(item.text)
  }, [])

  const cancelEditingQueueItem = useCallback(() => {
    setEditingQueueItemId(null)
    setEditingQueueText('')
    setModelEditingQueueItemId(null)
  }, [])

  const commitEditingQueueItem = useCallback(
    (item: QueuedPromptItem) => {
      const trimmed = editingQueueText.trim()
      if (!trimmed && (!item.attachments || item.attachments.length === 0)) {
        pushToast({
          id: 'followup-edit-empty',
          tone: 'warn',
          message: '追问文本不能为空，如需移除请点击删除按钮',
          durationMs: 2200
        })
        return
      }
      onUpdateQueueItem?.(item.id, trimmed)
      setEditingQueueItemId(null)
      setEditingQueueText('')
    },
    [editingQueueText, onUpdateQueueItem]
  )

  // Reset aborting transition once sending settles
  useEffect(() => {
    if (!isSending) {
      setAborting(false)
    }
  }, [isSending])

  const handleAbortClick = useCallback(async () => {
    if (aborting || !isSending) return
    setAborting(true)
    try {
      await onAbort()
    } catch (err) {
      setAborting(false)
      pushToast({
        tone: 'error',
        message: `停止生成失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }, [aborting, isSending, onAbort])

  // Close toolbar popovers when @ or / autocomplete activates
  useEffect(() => {
    if (activeToken && openPopover) {
      setOpenPopover(null)
    }
  }, [activeToken, openPopover])

  // Ensure engine models are loaded when user opens the model picker
  useEffect(() => {
    if (!modelPopoverOpen) return
    onEnsureModelsLoaded?.()
  }, [modelPopoverOpen, onEnsureModelsLoaded])

  // Register open toolbar popover on shared LIFO modalEscapeStack
  useEffect(() => {
    if (!openPopover) return
    return pushModalEscape(() => {
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    })
  }, [openPopover])

  const selectModelId = useCallback(
    (modelId: string | null) => {
      void onModelChange(modelId)
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [onModelChange]
  )

  const selectPermissionMode = useCallback(
    (mode: UnifiedMode) => {
      if (mode === 'auto' && !canUseAutoMode) return
      if (mode === 'turbo' && !canUseTurboMode) return
      void onModeChange(mode)
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [canUseAutoMode, canUseTurboMode, onModeChange]
  )

  // Close open popover on outside click, plus keyboard nav for mode popover (Escape handled by modalEscapeStack)
  useEffect(() => {
    if (!openPopover) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && shellRef.current && shellRef.current.contains(target)) return
      if (target instanceof Element && target.closest('[data-model-picker-submenu="true"]')) return
      setOpenPopover(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      const targetEl = e.target as HTMLElement | null
      if (
        targetEl &&
        (targetEl.tagName === 'TEXTAREA' ||
          targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'SELECT' ||
          targetEl.isContentEditable)
      ) {
        return
      }
      if (openPopover === 'mode') {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i + 1) % COMPOSER_MODES.length)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setModeHighlightIdx((i) => (i - 1 + COMPOSER_MODES.length) % COMPOSER_MODES.length)
        } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          e.preventDefault()
          const target = COMPOSER_MODES[modeHighlightIdx]
          if (target) selectPermissionMode(target.id)
        }
      }
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [openPopover, modeHighlightIdx, selectPermissionMode])

  const togglePlusPopover = () => {
    setActiveToken(null)
    setOpenPopover((cur) => (cur === 'plus' ? null : 'plus'))
  }

  const toggleEnginePopover = () => {
    setActiveToken(null)
    if (!canSwitchEngineDirectly) {
      setOpenPopover(null)
      onOpenSwitchEngine?.()
      return
    }
    setOpenPopover((cur) => (cur === 'engine' ? null : 'engine'))
  }

  const selectDirectEngine = (engine: EngineId) => {
    setOpenPopover(null)
    if (engine === session.engine) {
      window.requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    void onSwitchEmptyEngine?.(engine)
  }

  const toggleModelPopover = () => {
    setActiveToken(null)
    if (modelPopoverOpen) {
      setOpenPopover(null)
      return
    }
    setOpenPopover('model')
  }

  const toggleSkillPopover = () => {
    setActiveToken(null)
    if (skillPopoverOpen) {
      setOpenPopover(null)
      return
    }
    setSkillQuery('')
    setOpenPopover('skills')
    window.requestAnimationFrame(() => skillSearchRef.current?.focus())
  }

  const pinnedSkillCommand = useMemo(
    () => (pinnedSkill ? formatPinnedSkillCommand(session.engine, pinnedSkill.name) : ''),
    [pinnedSkill, session.engine]
  )

  const filteredCatalogSkills = useMemo(() => {
    const allSkills = composerCatalog?.skills ?? []
    const needle = skillQuery.trim().toLowerCase()
    const matched = needle
      ? allSkills.filter((skill) => {
          const cmd = formatPinnedSkillCommand(session.engine, skill.name).toLowerCase()
          return (
            skill.name.toLowerCase().includes(needle) ||
            (skill.label ?? '').toLowerCase().includes(needle) ||
            (skill.description ?? '').toLowerCase().includes(needle) ||
            cmd.includes(needle)
          )
        })
      : allSkills
    if (!pinnedSkill) return matched
    const pinnedNameLower = pinnedSkill.name.toLowerCase()
    return [...matched].sort((a, b) => {
      const aPinned = a.name.toLowerCase() === pinnedNameLower ? 0 : 1
      const bPinned = b.name.toLowerCase() === pinnedNameLower ? 0 : 1
      return aPinned - bPinned
    })
  }, [composerCatalog?.skills, skillQuery, session.engine, pinnedSkill])

  const handleTogglePinSkillFromCatalog = useCallback(
    (skill: ComposerCommandEntry) => {
      if (!onPinnedSkillChange) return
      const isAlreadyPinned = Boolean(
        pinnedSkill && pinnedSkill.name.toLowerCase() === skill.name.toLowerCase()
      )
      if (isAlreadyPinned) {
        void onPinnedSkillChange(null)
      } else {
        const binding = buildPinnedSkillBinding({
          name: skill.name,
          label: skill.label,
          description: skill.description,
          source:
            skill.source === 'project' || skill.source === 'user' || skill.source === 'builtin'
              ? skill.source
              : undefined
        })
        if (binding) {
          void onPinnedSkillChange(binding)
        }
      }
      setOpenPopover(null)
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [onPinnedSkillChange, pinnedSkill]
  )

  const handleTogglePinSkillFromPopup = useCallback(
    (item: SlashPaletteItem) => {
      if (!onPinnedSkillChange || !activeToken) return
      const bareName = item.command.replace(/^[/|$]+/, '')
      const isAlreadyPinned = Boolean(
        pinnedSkill && pinnedSkill.name.toLowerCase() === bareName.toLowerCase()
      )
      const nextText = removeSlashTokenFromText(value, activeToken.start, activeToken.end)
      onChange(nextText)
      setActiveToken(null)
      if (isAlreadyPinned) {
        void onPinnedSkillChange(null)
      } else {
        const matchedCatalog = (composerCatalog?.skills ?? []).find(
          (s) => s.name.toLowerCase() === bareName.toLowerCase()
        )
        const binding = buildPinnedSkillBinding({
          name: matchedCatalog?.name ?? bareName,
          label: matchedCatalog?.label ?? item.label,
          description: matchedCatalog?.description ?? item.description,
          source:
            matchedCatalog?.source === 'project' ||
            matchedCatalog?.source === 'user' ||
            matchedCatalog?.source === 'builtin'
              ? matchedCatalog.source
              : undefined
        })
        if (binding) {
          void onPinnedSkillChange(binding)
        }
      }
      window.requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [onPinnedSkillChange, activeToken, pinnedSkill, value, onChange, composerCatalog?.skills]
  )

  const toggleModePopover = () => {
    setActiveToken(null)
    if (modePopoverOpen) {
      setOpenPopover(null)
      return
    }
    const idx = COMPOSER_MODES.findIndex((m) => m.id === session.mode)
    setModeHighlightIdx(idx >= 0 ? idx : 0)
    setOpenPopover('mode')
  }

  const toggleContextPopover = () => {
    setActiveToken(null)
    setOpenPopover((cur) => (cur === 'context' ? null : 'context'))
  }

  const renderModeIcon = (mode: UnifiedMode, size = 13) => {
    switch (mode) {
      case 'read-only':
        return <Shield size={size} />
      case 'approve-edits':
        return <Hand size={size} />
      case 'auto':
        return <Zap size={size} />
      case 'turbo':
        return <Flame size={size} />
    }
  }

  const slashCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        id: 'btw',
        command: '/btw',
        label: '右侧侧聊插问',
        description: '在右侧侧聊窗口直接旁路提问，不打断主线且不走插队',
        keywords: ['btw', '插问', '顺便', '旁路', '侧聊', 'side'],
        action: 'insert',
        insertText: '/btw ',
        badge: '侧聊',
        badgeTone: 'info'
      },
      {
        id: 'compact',
        command: '/compact',
        label: isCompacting ? '正在压缩上下文…' : '压缩上下文',
        description: isCompacting
          ? '正在生成 Checkpoint 摘要并释放上下文窗口…'
          : '生成 Checkpoint 摘要并释放上下文窗口',
        keywords: ['compact', 'yasuo', '压缩', 'checkpoint'],
        disabled: isSending || isCompacting
      },
      {
        id: 'switch',
        command: '/switch',
        label: '切换引擎续接',
        description: `从 ${session.engine.toUpperCase()} 生成交接包并切换到另一引擎`,
        keywords: ['switch', 'engine', '切换', '引擎', 'agy', 'codex'],
        disabled: isSending || isCompacting
      },
      {
        id: 'export',
        command: '/export',
        label: '导出 Markdown',
        description: canExport
          ? '导出干净 GFM 对话记录到剪贴板或本地文件'
          : '当前会话暂无可导出的已落盘消息',
        keywords: ['export', 'markdown', 'md', '导出'],
        disabled: !canExport
      },
      {
        id: 'readonly',
        command: '/readonly',
        label: '切换至只读模式',
        description: '锁定底层的只读权限，禁止写入或执行修改',
        keywords: ['readonly', 'ro', '只读', 'plan']
      },
      {
        id: 'approve',
        command: '/approve',
        label: '切换至审批模式',
        description: '写文件或执行命令前弹窗人工确认',
        keywords: ['approve', '审批', 'confirm']
      },
      {
        id: 'auto',
        command: '/auto',
        label: '切换至自动模式',
        description: canUseAutoMode ? '允许工作区内自动执行修改与常规命令' : autoModeReason ?? '远端策略已禁用',
        keywords: ['auto', '自动'],
        disabled: !canUseAutoMode
      },
      {
        id: 'turbo',
        command: '/turbo',
        label: '切换至完全权限',
        description: canUseTurboMode
          ? '无沙箱跳过全部审批，直接执行'
          : turboModeReason ?? '远端策略已禁用',
        keywords: ['turbo', 'yolo', 'full', '完全权限', '全权限', '极速', '全放行', 'danger'],
        disabled: !canUseTurboMode
      },
      {
        id: 'usage',
        command: '/usage',
        label: '查看 Token 账本报表',
        description: '打开多维 Token 统计、缓存命中率与配额面板',
        keywords: ['usage', 'token', '账本', '报表', 'quota']
      },
      {
        id: 'new',
        command: '/new',
        label: '新建同项目会话',
        description: `在当前项目下快速创建新的 ${session.engine.toUpperCase()} 会话`,
        keywords: ['new', '新建', 'session', '对话']
      },
      {
        id: 'diff',
        command: '/diff',
        label: '查看工作区变更',
        description: '在右侧工作台打开 Git / SVN 变更与 Diff 审阅视图',
        keywords: ['diff', 'vcs', 'git', 'svn', '变更', '改动'],
        disabled: !projectId || !onOpenVcsPanel
      },
      {
        id: 'model',
        command: '/model',
        label: '切换会话模型',
        description: '打开模型与推理档位选择菜单',
        keywords: ['model', '模型', '档位', 'effort']
      },
      {
        id: 'clear',
        command: '/clear',
        label: '清空输入框',
        description: '清除当前输入框中的未发送草稿内容',
        keywords: ['clear', 'reset', '清空', '清除']
      },
      {
        id: 'settings',
        command: '/settings',
        label: '打开设置',
        description: '打开引擎、上下文、外观与权限规则设置面板',
        keywords: ['settings', 'config', '设置', '配置']
      }
    ],
    [
      session.engine,
      projectId,
      onOpenVcsPanel,
      isSending,
      isCompacting,
      canExport,
      canUseAutoMode,
      autoModeReason,
      canUseTurboMode,
      turboModeReason
    ]
  )

  const slashPaletteItems = useMemo<SlashPaletteItem[]>(() => {
    if (activeToken?.kind === '/') {
      return buildSlashPaletteItems({
        query: activeToken.query,
        engine: session.engine,
        workbenchCommands: slashCommands,
        catalog: composerCatalog,
        promptTemplates
      })
    }
    if (activeToken?.kind === '$') {
      return buildSkillPaletteItems({
        query: activeToken.query,
        engine: session.engine,
        catalog: composerCatalog
      })
    }
    return []
  }, [activeToken, session.engine, slashCommands, composerCatalog, promptTemplates])

  const atMentionItems = useMemo<AtMentionItem[]>(() => {
    if (activeToken?.kind !== '@') return []
    return buildAtMentionItems({
      query: activeToken.query,
      engine: session.engine,
      fileMatches: atMatches,
      openTabPaths,
      vcsFiles,
      rules: composerCatalog?.rules ?? [],
      skills: composerCatalog?.skills ?? []
    })
  }, [activeToken, session.engine, atMatches, openTabPaths, vcsFiles, composerCatalog])

  // Debounced @file + @folder fuzzy search with monotonic sequence guard against stale responses
  useEffect(() => {
    if (!projectId || activeToken?.kind !== '@') {
      atRequestSeqRef.current += 1
      setAtMatches([])
      setAtLoading(false)
      return
    }
    let cancelled = false
    const reqSeq = ++atRequestSeqRef.current
    setAtLoading(true)
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(projectId, activeToken.query, 24, { includeDirectories: true })
        .then((res) => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches(res)
            setAtLoading(false)
          }
        })
        .catch(() => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches([])
            setAtLoading(false)
          }
        })
    }, 65)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, activeToken])

  useEffect(() => {
    if (activeToken?.kind === '/' || activeToken?.kind === '$') {
      setSelectedIndex(findFirstEnabledIndex(slashPaletteItems))
    } else if (activeToken?.kind === '@') {
      setSelectedIndex(atMentionItems.length > 0 ? 0 : -1)
    } else {
      setSelectedIndex(0)
    }
  }, [activeToken?.kind, activeToken?.query, slashPaletteItems, atMentionItems.length])

  // Keep highlighted autocomplete option visible within the scrollable popup
  useEffect(() => {
    if (!activeToken || selectedIndex < 0) return
    popupItemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeToken, selectedIndex])

  const popupItemsCount =
    activeToken?.kind === '@'
      ? atMentionItems.length
      : activeToken?.kind === '/' || activeToken?.kind === '$'
        ? slashPaletteItems.length
        : 0

  const referencedFiles = useMemo(() => extractReferencedFiles(value), [value])

  const promptTokenOptions = useMemo(() => {
    const knownSkillNames = new Set<string>()
    const knownCommandNames = new Set<string>()
    for (const skill of composerCatalog?.skills ?? []) {
      knownSkillNames.add(skill.name.toLowerCase())
    }
    for (const cmd of composerCatalog?.commands ?? []) {
      if (cmd.category === 'workflow') {
        knownSkillNames.add(cmd.name.toLowerCase())
      } else {
        knownCommandNames.add(cmd.name.toLowerCase())
      }
    }
    for (const wb of slashCommands) {
      knownCommandNames.add(wb.command.replace(/^\/+/, '').toLowerCase())
    }
    for (const tpl of promptTemplates ?? []) {
      const bare = tpl.trigger.trim().replace(/^\/+/, '').toLowerCase()
      if (bare) knownCommandNames.add(bare)
    }
    return { knownSkillNames, knownCommandNames }
  }, [composerCatalog?.skills, composerCatalog?.commands, slashCommands, promptTemplates])

  const normalizedPromptValue = useMemo(() => normalizeTextareaLineEndings(value), [value])
  const promptSegments = useMemo(
    () => tokenizePromptText(normalizedPromptValue, promptTokenOptions),
    [normalizedPromptValue, promptTokenOptions]
  )
  const hasInlineHighlights = useMemo(
    () => promptSegments.some((seg) => seg.kind !== 'text'),
    [promptSegments]
  )

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const pending = pendingCaretRef.current
    if (pending && el.value === pending.expectedValue) {
      pendingCaretRef.current = null
      syncTextareaLayout(false)
      if (pending.focus && document.activeElement !== el) {
        el.focus()
      }
      const safePos = Math.max(0, Math.min(pending.pos, el.value.length))
      el.setSelectionRange(safePos, safePos)
      syncBackdropMetrics()
      syncBackdropScroll()
      const raf = window.requestAnimationFrame(() => {
        syncBackdropMetrics()
        syncBackdropScroll()
      })
      return () => window.cancelAnimationFrame(raf)
    }
    syncTextareaLayout(true)
    return undefined
  }, [
    value,
    hasInlineHighlights,
    isComposing,
    syncTextareaLayout,
    syncBackdropMetrics,
    syncBackdropScroll
  ])

  const updateCaretToken = useCallback(
    (nextText: string, caretPos: number) => {
      const nextToken = detectComposerToken(nextText, caretPos)
      setActiveToken((prev) => {
        if (
          nextToken?.kind === '@' &&
          projectId &&
          (prev?.kind !== '@' || prev.query !== nextToken.query)
        ) {
          // Immediately mark loading and clear stale matches during debounce window
          setAtLoading(true)
          setAtMatches([])
        } else if (nextToken?.kind !== '@') {
          setAtLoading(false)
        }
        return nextToken
      })
    },
    [projectId]
  )

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    pendingCaretRef.current = null
    const next = e.target.value
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
    onChange(next)
    if (composingRef.current) return
    updateCaretToken(next, e.target.selectionStart ?? next.length)
  }

  const applyAtItemSelection = (item: AtMentionItem) => {
    if (!activeToken || activeToken.kind !== '@') return
    const { nextText, nextCaret } = applyComposerTokenReplacement(
      value,
      activeToken,
      item.insertText
    )
    scheduleCaretRestore(nextCaret, nextText, true)
    onChange(nextText)
    setActiveToken(null)
    setAtLoading(false)
    setAtMatches([])
  }

  const applySlashPaletteSelection = (item: SlashPaletteItem) => {
    if (item.disabled || !activeToken) return
    if (item.action === 'insert' && item.insertText) {
      const { nextText, nextCaret } = applyComposerTokenReplacement(
        value,
        activeToken,
        item.insertText
      )
      scheduleCaretRestore(nextCaret, nextText, true)
      onChange(nextText)
      setActiveToken(null)
      return
    }
    const nextText =
      activeToken.kind === '/'
        ? removeSlashTokenFromText(value, activeToken.start, activeToken.end)
        : value
    const cmdId = item.workbenchCommandId ?? item.id
    setActiveToken(null)
    if (cmdId === 'clear') {
      onChange('')
      window.requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    if (cmdId === 'model') {
      onChange(nextText)
      setOpenPopover('model')
      return
    }
    if (cmdId === 'diff') {
      onChange(nextText)
      onOpenVcsPanel?.()
      window.requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    onChange(nextText)
    onSlashCommand(cmdId)
    window.requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const triggerTokenFromMenu = (trigger: ComposerTriggerKind) => {
    const el = textareaRef.current
    const caret = el?.selectionStart ?? normalizedPromptValue.length
    const { nextText, nextCaret, token } = prepareTriggerInsertion(
      normalizedPromptValue,
      caret,
      trigger
    )
    scheduleCaretRestore(nextCaret, nextText, true)
    onChange(nextText)
    if (trigger === '@' && projectId) {
      setAtLoading(true)
      setAtMatches([])
    }
    setActiveToken(token)
  }

  const handleInsertVcsChangesFromMenu = () => {
    if (vcsFiles.length === 0) return
    const subset = vcsFiles.slice(0, 8).map((f) => `@${f.relPath.replace(/\\/g, '/')}`)
    const suffix = vcsFiles.length > 8 ? ` （共 ${vcsFiles.length} 个变更文件）` : ''
    const snippet = `${subset.join(' ')}${suffix} `
    const el = textareaRef.current
    const caret = el?.selectionStart ?? normalizedPromptValue.length
    const needsSpace = caret > 0 && !/\s/.test(normalizedPromptValue[caret - 1] ?? '')
    const fullInsert = needsSpace ? ` ${snippet}` : snippet
    const next =
      normalizedPromptValue.slice(0, caret) + fullInsert + normalizedPromptValue.slice(caret)
    const nextCaret = caret + fullInsert.length
    scheduleCaretRestore(nextCaret, next, true)
    onChange(next)
  }

  const handleTogglePlanModeFromMenu = () => {
    if (session.mode === 'read-only') {
      const candidate = prevNonPlanModeRef.current
      const fallback: UnifiedMode =
        candidate === 'turbo' && !canUseTurboMode
          ? canUseAutoMode
            ? 'auto'
            : 'approve-edits'
          : candidate === 'auto' && !canUseAutoMode
            ? 'approve-edits'
            : candidate
      selectPermissionMode(fallback)
    } else {
      prevNonPlanModeRef.current = session.mode
      selectPermissionMode('read-only')
    }
  }

  const selectRunningSendMode = (next: RunningSendMode) => {
    setRunningSendMode(next)
    try {
      window.localStorage.setItem(RUNNING_SEND_MODE_STORAGE, next)
    } catch {
      // ignore storage errors
    }
  }

  const canUseSteerAction = Boolean(supportsSteer && onSteer && !editResendState)
  const canUseEnqueueAction = Boolean(onEnqueue && !editResendState)
  const isBtwDraft = useMemo(() => Boolean(parseBtwCommand(value)), [value])
  const canSubmitBtw = Boolean(isBtwDraft && onBtwSubmit && !editResendState)
  const canSwitchRunningMode = canUseSteerAction && canUseEnqueueAction
  const effectiveRunningMode: RunningSendMode = canSwitchRunningMode
    ? runningSendMode
    : canUseSteerAction
      ? 'steer'
      : 'enqueue'

  const dispatchSteerOrSlashQueue = useCallback(() => {
    if (parseQueuedSlashCommand(value) && canUseEnqueueAction) {
      void onEnqueue?.()
      return
    }
    if (!steeringInFlight) {
      void onSteer?.()
    }
  }, [value, canUseEnqueueAction, onEnqueue, steeringInFlight, onSteer])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Strictly guard CJK IME composition (never trigger send/select while choosing IME candidates!)
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }

    const hasNoModifiers = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey

    // 1. Floating @context / /command / $skill menu keyboard navigation
    if (activeToken?.kind === '@' && atLoading && activeToken.query.length > 0) {
      // Prevent accidental send of partial @query or selecting stale items while debounced search is in flight
      if ((e.key === 'Enter' || e.key === 'Tab') && hasNoModifiers) {
        e.preventDefault()
        return
      }
    }

    if (activeToken && popupItemsCount > 0) {
      if (e.key === 'ArrowDown' && hasNoModifiers) {
        e.preventDefault()
        if (activeToken.kind === '/' || activeToken.kind === '$') {
          setSelectedIndex((i) => findNextEnabledIndex(slashPaletteItems, i, 1))
        } else {
          setSelectedIndex((i) => (i + 1) % popupItemsCount)
        }
        return
      }
      if (e.key === 'ArrowUp' && hasNoModifiers) {
        e.preventDefault()
        if (activeToken.kind === '/' || activeToken.kind === '$') {
          setSelectedIndex((i) => findNextEnabledIndex(slashPaletteItems, i, -1))
        } else {
          setSelectedIndex((i) => (i - 1 + popupItemsCount) % popupItemsCount)
        }
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && hasNoModifiers) {
        if (activeToken.kind === '@') {
          e.preventDefault()
          const match = atMentionItems[selectedIndex]
          if (match) applyAtItemSelection(match)
          return
        }
        const cmd =
          (selectedIndex >= 0 ? slashPaletteItems[selectedIndex] : undefined) ??
          slashPaletteItems.find((c) => !c.disabled)
        if (cmd && !cmd.disabled) {
          e.preventDefault()
          applySlashPaletteSelection(cmd)
          return
        }
        // When running/compacting disables immediate /compact or /switch in the palette,
        // allow Enter to close the popup and fall through to queue submission instead of deadlocking.
        if (
          e.key === 'Enter' &&
          (isSending || isCompacting) &&
          canUseEnqueueAction &&
          parseQueuedSlashCommand(value)
        ) {
          setActiveToken(null)
        } else {
          e.preventDefault()
          return
        }
      }
    }

    // 2. Prompt history navigation with ArrowUp / ArrowDown (supports multi-line paging)
    const el = textareaRef.current
    const caret = el?.selectionStart ?? 0
    const selectionEnd = el?.selectionEnd ?? 0
    if (
      (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const nav = resolveHistoryNavigation({
        direction: e.key === 'ArrowUp' ? 'up' : 'down',
        value,
        caret,
        selectionEnd,
        history,
        historyIdx: historyIdxRef.current,
        savedDraft: savedDraftBeforeHistoryRef.current,
        browsingUnedited: browsingHistoryUneditedRef.current
      })
      if (nav.handled) {
        e.preventDefault()
        historyIdxRef.current = nav.nextHistoryIdx
        savedDraftBeforeHistoryRef.current = nav.nextSavedDraft
        browsingHistoryUneditedRef.current = nav.nextBrowsingUnedited
        const normalizedNext = normalizeTextareaLineEndings(nav.nextValue)
        scheduleCaretRestore(nav.nextCaret, normalizedNext, false)
        onChange(normalizedNext)
        return
      }
    }

    // 3. Send, Send & Move On (Ctrl+Shift+Enter), Steer, or Enqueue shortcut
    // (Shift+Enter inserts newline; Alt+Enter triggers alternate running mode without colliding with Ctrl+Shift+Enter)
    const enterAction = resolveComposerEnterAction({
      key: e.key,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      isComposing: composingRef.current || e.nativeEvent.isComposing,
      sendOnEnter
    })
    if (enterAction !== 'none') {
      // `/btw` always dispatches directly to the right-side SideChat drawer —
      // never enters steer (interject) or follow-up queue mode, even while running/compacting.
      if (
        canSubmitBtw &&
        (enterAction === 'plain-submit' ||
          enterAction === 'modifier-submit' ||
          enterAction === 'alt-running-mode')
      ) {
        e.preventDefault()
        setOpenPopover(null)
        setActiveToken(null)
        void onBtwSubmit?.()
        return
      }

      const hasQueueContent = Boolean(value.trim()) || attachments.length > 0 || quotes.length > 0
      const preferSteerWhileRunning = effectiveRunningMode === 'steer' && canUseSteerAction

      // Alt+Enter explicitly triggers the opposite running mode when both are available (or the sole available one)
      if (enterAction === 'alt-running-mode' && isSending && !isCompacting && !editResendState) {
        const altTarget: RunningSendMode | null = canSwitchRunningMode
          ? preferSteerWhileRunning
            ? 'enqueue'
            : 'steer'
          : canUseEnqueueAction
            ? 'enqueue'
            : canUseSteerAction
              ? 'steer'
              : null
        if (!altTarget || !hasQueueContent) return
        e.preventDefault()
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message:
              altTarget === 'steer'
                ? '正在暂存图片附件，请稍候完成后再补充'
                : '正在暂存图片附件，请稍候完成后再加入队列',
            durationMs: 2400
          })
          return
        }
        if (altTarget === 'steer') {
          dispatchSteerOrSlashQueue()
        } else {
          void onEnqueue?.()
        }
        return
      }

      if (enterAction === 'send-and-move-on') {
        e.preventDefault()
        setOpenPopover(null)
        setActiveToken(null)
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (isSending || isCompacting || isCompactAndSending) {
          pushToast({
            id: 'composer-busy-send',
            tone: 'info',
            message: isCompactAndSending
              ? '正在压缩并发送，请稍候完成后再使用「发送并切下一会话」'
              : isCompacting
                ? '正在压缩上下文，完成后可使用「发送并切下一会话」'
                : '模型正在生成中，请先停止或等待本轮结束后再使用「发送并切下一会话」',
            durationMs: 2600
          })
          return
        }
        if (hasQueueContent) {
          if (onSendAndMoveOn && !editResendState) {
            void onSendAndMoveOn()
          } else {
            void onSend()
          }
        }
        return
      }

      if (enterAction === 'modifier-submit') {
        e.preventDefault()
        setOpenPopover(null)
        setActiveToken(null)
        if (isCompactAndSending) {
          pushToast({
            id: 'composer-busy-send',
            tone: 'info',
            message: '正在压缩并发送，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
        } else if (isCompacting) {
          if (hasQueueContent && !editResendState) {
            if (canUseSteerAction && !steeringInFlight) {
              dispatchSteerOrSlashQueue()
            } else if (canUseEnqueueAction) {
              void onEnqueue?.()
            } else {
              pushToast({
                id: 'composer-busy-send',
                tone: 'info',
                message: '正在压缩上下文，消息将在压缩完成后自动发送',
                durationMs: 2800
              })
            }
          } else {
            pushToast({
              id: 'composer-busy-send',
              tone: 'info',
              message: '正在压缩上下文，输入消息可排队并在压缩完成后自动发送',
              durationMs: 2600
            })
          }
        } else if (isSending) {
          if (preferSteerWhileRunning && hasQueueContent) {
            dispatchSteerOrSlashQueue()
          } else if (canUseEnqueueAction && hasQueueContent) {
            void onEnqueue?.()
          } else {
            pushToast({
              id: 'composer-busy-send',
              tone: 'info',
              message: preferSteerWhileRunning
                ? canUseEnqueueAction
                  ? '输入补充内容后可无损注入当前回合（Alt+Enter 加入待发队列）'
                  : '输入补充内容后可无损注入当前回合'
                : canUseEnqueueAction
                  ? canUseSteerAction
                    ? '输入追问内容后可加入待发队列（Alt+Enter 补充当前轮），或点击停止中断当前生成'
                    : '输入追问内容后可加入待发队列，或点击停止中断当前生成'
                  : '模型正在生成中，点击停止可中断或等待完成后发送',
              durationMs: 2600
            })
          }
        } else if (hasQueueContent) {
          void onSend()
        }
        return
      }
      if (enterAction === 'plain-submit') {
        if (isCompactAndSending) {
          e.preventDefault()
          return
        }
        if (isCompacting) {
          // Let plain Enter insert a newline so the user can draft the next prompt smoothly
          return
        }
        if (isSending) {
          if (!hasQueueContent) return
          if (preferSteerWhileRunning) {
            e.preventDefault()
            setOpenPopover(null)
            setActiveToken(null)
            if (stagingCount > 0) {
              pushToast({
                id: 'composer-staging-send',
                tone: 'info',
                message: '正在暂存图片附件，请稍候完成后再补充',
                durationMs: 2400
              })
              return
            }
            dispatchSteerOrSlashQueue()
            return
          }
          if (!canUseEnqueueAction) return
          e.preventDefault()
          setOpenPopover(null)
          setActiveToken(null)
          if (stagingCount > 0) {
            pushToast({
              id: 'composer-staging-send',
              tone: 'info',
              message: '正在暂存图片附件，请稍候完成后再加入队列',
              durationMs: 2400
            })
            return
          }
          void onEnqueue?.()
          return
        }
        e.preventDefault()
        setOpenPopover(null)
        setActiveToken(null)
        if (stagingCount > 0) {
          pushToast({
            id: 'composer-staging-send',
            tone: 'info',
            message: '正在暂存图片附件，请稍候完成后再发送',
            durationMs: 2400
          })
          return
        }
        if (hasQueueContent) {
          void onSend()
        }
      }
    }
  }

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (isInternalTextareaDragRef.current) return
    const mode = classifyComposerDragTransfer(e.dataTransfer.types, e.dataTransfer.items, {
      allowPlainText: true
    })
    if (mode) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (dragOverlayMode !== mode) setDragOverlayMode(mode)
    }
  }

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOverlayMode(null)
    }
  }

  const handleIncomingLocalFiles = useCallback(
    (allFiles: File[]) => {
      if (allFiles.length === 0) return
      const partitioned = partitionComposerIncomingFiles(allFiles, {
        projectRootPath: project?.rootPath ?? null,
        maxImageBytes: MAX_IMAGE_ATTACHMENT_BYTES,
        getPathForFile: getLocalPathForFile
      })
      const imagesForStaging = [...partitioned.imageFiles, ...partitioned.oversizedImages]
      if (imagesForStaging.length > 0) {
        onStageFiles(imagesForStaging)
      }
      if (partitioned.fileReferences.length > 0) {
        const refs = partitioned.fileReferences.map((item) => item.referenceText)
        const nextDraft = appendFileReferencesToDraft(
          normalizeTextareaLineEndings(value),
          refs
        )
        scheduleCaretRestore(nextDraft.length, nextDraft, true)
        onChange(nextDraft)
        const names = partitioned.fileReferences
          .slice(0, 2)
          .map((item) =>
            item.isOversized
              ? `${item.file.name || '文件'} (${formatHandoffBytes(item.file.size)})`
              : item.file.name || item.relPath || '文件'
          )
          .join('、')
        const extra =
          partitioned.fileReferences.length > 2
            ? ` 等 ${partitioned.fileReferences.length} 个文件`
            : ''
        const hasOversized = partitioned.fileReferences.some((item) => item.isOversized)
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: hasOversized
            ? `超大非图片文件已自动降级为路径引用：${names}${extra}`
            : `已转为路径引用：${names}${extra}`,
          durationMs: 3200
        })
      }
      if (partitioned.unresolvedNonImages.length > 0) {
        pushToast({
          tone: 'warn',
          message: `已跳过 ${partitioned.unresolvedNonImages.length} 个非图片文件（当前环境无法解析本地路径，引用项目文件请使用 @）`,
          durationMs: 3200
        })
      }
    },
    [project?.rootPath, onStageFiles, value, onChange, scheduleCaretRestore]
  )

  const handleIncomingDraggedChatFile = useCallback(
    async (rawHref: string, label?: string) => {
      let targetHref = rawHref
      if (project?.id && shouldResolveDraggedFileInWorkspace(rawHref)) {
        try {
          const resolved = await transport.resolveWorkspaceLink(project.id, rawHref)
          if (resolved.isWorkspaceFile && resolved.relPath) {
            const lineSuffix =
              resolved.startLine !== undefined
                ? resolved.endLine !== undefined && resolved.endLine !== resolved.startLine
                  ? `#L${resolved.startLine}-L${resolved.endLine}`
                  : `#L${resolved.startLine}`
                : ''
            targetHref = `${resolved.relPath}${lineSuffix}`
          }
        } catch {
          // Fall back to raw href when workspace link lookup fails
        }
      }

      const normalized = normalizeDraggedFileHrefToReference(targetHref, {
        projectRootPath: project?.rootPath ?? null,
        label
      })
      if (!normalized) return

      const currentDraft = normalizeTextareaLineEndings(latestValueRef.current)
      const nextDraft = appendFileReferencesToDraft(currentDraft, [normalized.referenceText])
      scheduleCaretRestore(nextDraft.length, nextDraft, true)
      if (nextDraft !== currentDraft) {
        onChange(nextDraft)
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: `已添加文件引用：${normalized.displayName}`,
          durationMs: 2400
        })
      } else {
        pushToast({
          id: 'composer-file-path-ref',
          tone: 'info',
          message: `输入框已包含该文件引用：${normalized.displayName}`,
          durationMs: 2000
        })
      }
    },
    [project?.id, project?.rootPath, onChange, scheduleCaretRestore]
  )

  const handleIncomingDraggedText = useCallback(
    (text: string) => {
      if (!text.trim()) return
      const el = textareaRef.current
      const currentDraft = normalizeTextareaLineEndings(latestValueRef.current)
      const normalizedText = normalizeTextareaLineEndings(text)
      const { nextDraft, nextCursor } = insertTextAtDraftSelection(currentDraft, normalizedText, {
        start: el ? el.selectionStart : currentDraft.length,
        end: el ? el.selectionEnd : currentDraft.length
      })
      scheduleCaretRestore(nextCursor, nextDraft, true)
      onChange(nextDraft)
    },
    [onChange, scheduleCaretRestore]
  )

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (isInternalTextareaDragRef.current) {
      isInternalTextareaDragRef.current = false
      setDragOverlayMode(null)
      return
    }
    setDragOverlayMode(null)

    const dt = e.dataTransfer
    const chatFileRaw = dt.getData(PATCHBAY_CHAT_FILE_MIME)
    if (chatFileRaw) {
      const parsed = parseChatDraggedFilePayload(chatFileRaw)
      if (parsed) {
        e.preventDefault()
        void handleIncomingDraggedChatFile(parsed.href, parsed.label)
        return
      }
    }

    const chatTextRaw = dt.getData(PATCHBAY_CHAT_TEXT_MIME)
    if (chatTextRaw) {
      const parsed = parseChatDraggedTextPayload(chatTextRaw)
      if (parsed) {
        e.preventDefault()
        handleIncomingDraggedText(parsed.text)
        return
      }
    }

    const allFiles = [...dt.files]
    if (allFiles.length > 0) {
      e.preventDefault()
      handleIncomingLocalFiles(allFiles)
      return
    }

    const plainText = dt.getData('text/plain')
    if (plainText) {
      e.preventDefault()
      handleIncomingDraggedText(plainText)
    }
  }

  const previewableAttachments = useMemo(
    () =>
      attachments
        .map((att) => ({
          att,
          src: previewUrls[att.id] ?? ''
        }))
        .filter((item) => Boolean(item.src)),
    [attachments, previewUrls]
  )

  const lightboxIndex = useMemo(
    () =>
      lightboxAttachmentId
        ? previewableAttachments.findIndex((item) => item.att.id === lightboxAttachmentId)
        : -1,
    [lightboxAttachmentId, previewableAttachments]
  )
  const activeLightboxItem = lightboxIndex >= 0 ? previewableAttachments[lightboxIndex] ?? null : null

  useEffect(() => {
    if (lightboxAttachmentId && lightboxIndex < 0) {
      setLightboxAttachmentId(null)
    }
  }, [lightboxAttachmentId, lightboxIndex])

  const stepLightbox = useCallback(
    (delta: -1 | 1) => {
      if (previewableAttachments.length <= 1 || lightboxIndex < 0) return
      const nextIdx =
        (lightboxIndex + delta + previewableAttachments.length) % previewableAttachments.length
      const nextItem = previewableAttachments[nextIdx]
      if (nextItem) {
        setLightboxAttachmentId(nextItem.att.id)
      }
    },
    [previewableAttachments, lightboxIndex]
  )

  useEffect(() => {
    if (!activeLightboxItem || previewableAttachments.length <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepLightbox(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepLightbox(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeLightboxItem, previewableAttachments.length, stepLightbox])

  const handleRemoveFromLightbox = useCallback(() => {
    if (!activeLightboxItem) return
    const removeId = activeLightboxItem.att.id
    const remaining = previewableAttachments.filter((item) => item.att.id !== removeId)
    if (remaining.length > 0) {
      const nextIdx = Math.min(lightboxIndex, remaining.length - 1)
      setLightboxAttachmentId(remaining[nextIdx]?.att.id ?? null)
    } else {
      setLightboxAttachmentId(null)
    }
    onRemoveAttachment(removeId)
  }, [activeLightboxItem, previewableAttachments, lightboxIndex, onRemoveAttachment])

  const handleCopyLightboxImage = useCallback(async () => {
    if (!activeLightboxItem?.src) return
    const ok = await copyImageToClipboard(activeLightboxItem.src)
    if (!ok) {
      pushToast({
        tone: 'error',
        message: '复制图片失败：剪贴板不可用'
      })
      return
    }
    setLightboxCopied(true)
    pushToast({
      id: 'composer-lightbox-copied',
      tone: 'success',
      message: '已复制图片到剪贴板',
      durationMs: 1800
    })
    window.setTimeout(() => setLightboxCopied(false), 1600)
  }, [activeLightboxItem])

  const hasQueueableContent = Boolean(value.trim()) || attachments.length > 0 || quotes.length > 0
  const hasStashableContent = Boolean(value.trim()) || attachments.length > 0
  const hasLostQueuedImages = useMemo(
    () => queuedItems.some((item) => (item.lostImageCount ?? 0) > 0 && !(item.attachments?.length)),
    [queuedItems]
  )
  const canSteer =
    Boolean(supportsSteer && onSteer) &&
    (isSending || isCompacting) &&
    !editResendState &&
    !steeringInFlight &&
    stagingCount === 0 &&
    hasQueueableContent
  const canEnqueue =
    Boolean(onEnqueue) &&
    (isSending || isCompacting) &&
    !editResendState &&
    stagingCount === 0 &&
    hasQueueableContent
  const canSend =
    hasQueueableContent &&
    !isSending &&
    !isCompacting &&
    !isCompactAndSending &&
    stagingCount === 0
  const isAutoModeDegraded =
    (session.mode === 'auto' && !canUseAutoMode) ||
    (session.mode === 'turbo' && !canUseTurboMode)
  const degradedModeReason =
    session.mode === 'turbo'
      ? turboModeReason ?? '远端策略禁止完全权限模式，当前执行已降级锁定，建议切换为其他模式'
      : autoModeReason ?? '远端策略禁止自动模式，当前执行已降级锁定，建议切换为「审批」或「只读」'

  // Session-level Context Window & Token Usage derived metrics (dual-dimension breakdown)
  const isContextStale = Boolean(sessionContext?.contextCompactedStale)
  const rawCtxUsed = sessionContext?.contextUsed ?? null
  const ctxWindow = sessionContext?.contextWindow ?? null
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

  const showTokenSpeedCap = Boolean(hasConversation)
  const showContextCap = !showTokenSpeedCap && Boolean(hostContext || project)
  const hasCap = showTokenSpeedCap || showContextCap

  return (
    <div className="composer-dock">
      <div className="composer-shell" ref={shellRef}>
        {/* Token Speed Trend Bar Chart Popover anchored above Composer */}
        {speedPopoverOpen && showTokenSpeedCap && (
          <ComposerSpeedPopover
            isSending={isSending}
            source={tokenSpeedSource}
            totalOutputTokens={usage?.outputTokens ?? 0}
            onClose={() => setOpenPopover(null)}
          />
        )}

        {/* Session Context & Usage Popover anchored above Composer */}
        {contextPopoverOpen && (
          <div className="composer-context-popover" role="dialog" aria-label="当前会话上下文与用量">
            <div className="ctx-pop-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <strong>上下文与用量拆解</strong>
                <span className="badge" style={{ fontSize: 10 }}>
                  {contextBreakdown.cumulative.turnCount} 轮
                </span>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                title="关闭"
                onClick={() => setOpenPopover(null)}
              >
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
                    缓存读 {formatTokenCompact(cachedReadTokens)} · 写 {formatTokenCompact(cachedWriteTokens)} · 新增 {formatTokenCompact(uncachedInputTokens)}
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
                    正文 {formatTokenCompact(visibleOutputTokens)} · 推理 {formatTokenCompact(reasoningTokens)}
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
                  setOpenPopover(null)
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
                      setOpenPopover(null)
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
                      setOpenPopover(null)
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
                      setOpenPopover(null)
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
                      setOpenPopover(null)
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
        )}
        {/* Direct Engine Picker Popover (available before first message) */}
        {enginePopoverOpen && canSwitchEngineDirectly && (
          <div
            className="composer-picker-popover composer-engine-popover"
            role="listbox"
            aria-label="切换当前空会话引擎"
          >
            <div className="composer-picker-list">
              {(
                [
                  {
                    id: 'agy' as EngineId,
                    primary: 'Antigravity',
                    secondary: 'AGY',
                    description: 'Antigravity CLI (agy acp)'
                  },
                  {
                    id: 'codex' as EngineId,
                    primary: 'OpenAI Codex',
                    secondary: 'Codex',
                    description: 'Codex CLI (codex app-server)'
                  }
                ] as const
              ).map((item) => {
                const selected = session.engine === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`composer-picker-option${selected ? ' is-selected' : ''}`}
                    onClick={() => selectDirectEngine(item.id)}
                  >
                    <div className="composer-picker-option-main">
                      <div className="composer-picker-option-title">
                        <span>{item.primary}</span>
                        <span className="composer-picker-secondary-badge">{item.secondary}</span>
                      </div>
                      <div className="composer-picker-option-desc">{item.description}</div>
                    </div>
                    {selected && <Check size={13} className="composer-picker-check" />}
                  </button>
                )
              })}
            </div>
            <div className="composer-picker-footer-hint">
              未发送消息前可直接切换引擎；发送后仍可通过交接包切换
            </div>
          </div>
        )}
        {/* Antigravity-style Model Picker Popover */}
        {modelPopoverOpen && (
          <ModelPickerPopover
            engine={session.engine}
            selectedModelId={session.model}
            models={models}
            loading={modelsLoading}
            ariaLabel="切换当前会话模型"
            selectedServiceTier={serviceTier}
            onSelectServiceTier={onServiceTierChange}
            selectedReasoningSummary={reasoningSummary}
            onSelectReasoningSummary={onReasoningSummaryChange}
            onSelect={selectModelId}
            onRefresh={onRefreshModels}
            onClose={() => {
              setOpenPopover(null)
              window.requestAnimationFrame(() => textareaRef.current?.focus())
            }}
          />
        )}

        {/* Always-on Skill Selector Popover (dedicated, searchable, compact) */}
        {skillPopoverOpen && onPinnedSkillChange && (
          <div
            className="composer-picker-popover composer-skills-popover"
            role="dialog"
            aria-label="选择会话常驻技能"
          >
            <div className="composer-skills-head">
              <div className="composer-skills-head-title">
                <span className="composer-picker-section-title" style={{ padding: 0 }}>
                  常驻技能
                </span>
                <span className="composer-skills-count">
                  {(composerCatalog?.skills ?? []).length}
                </span>
              </div>
              <div className="composer-skills-head-actions">
                {pinnedSkill && (
                  <button
                    type="button"
                    className="composer-collab-skill-clear-btn"
                    onClick={() => {
                      void onPinnedSkillChange(null)
                      setOpenPopover(null)
                      window.requestAnimationFrame(() => textareaRef.current?.focus())
                    }}
                  >
                    解除常驻
                  </button>
                )}
                <button
                  type="button"
                  className="composer-popup-refresh-btn"
                  title="重新扫描本地 Skills"
                  disabled={catalogLoading}
                  onClick={() => refreshComposerCatalog()}
                >
                  <RefreshCw size={11} className={catalogLoading ? 'spin' : ''} />
                </button>
              </div>
            </div>

            {(composerCatalog?.skills ?? []).length > 0 && (
              <div className="composer-picker-search">
                <Search size={12} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
                <input
                  ref={skillSearchRef}
                  type="text"
                  value={skillQuery}
                  placeholder="搜索技能名称、命令或用途…"
                  aria-label="搜索常驻技能"
                  onChange={(e) => setSkillQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation()
                      setOpenPopover(null)
                      window.requestAnimationFrame(() => textareaRef.current?.focus())
                    }
                  }}
                />
                {skillQuery && (
                  <button
                    type="button"
                    className="composer-skills-search-clear"
                    title="清空搜索"
                    aria-label="清空搜索"
                    onClick={() => {
                      setSkillQuery('')
                      skillSearchRef.current?.focus()
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            )}

            {(composerCatalog?.skills ?? []).length === 0 ? (
              <div className="composer-collab-skills-empty">
                未扫描到可用技能（也可在输入框键入 {session.engine === 'codex' ? '$' : '/'} 选择技能后点图钉固定）
              </div>
            ) : filteredCatalogSkills.length === 0 ? (
              <div className="composer-collab-skills-empty">
                未找到匹配「{skillQuery.trim()}」的技能
              </div>
            ) : (
              <div
                className="composer-picker-list composer-skills-list"
                role="listbox"
                aria-label="常驻技能列表"
              >
                {filteredCatalogSkills.map((skill) => {
                  const isPinned = Boolean(
                    pinnedSkill &&
                      pinnedSkill.name.toLowerCase() === skill.name.toLowerCase()
                  )
                  const cmdText = formatPinnedSkillCommand(session.engine, skill.name)
                  return (
                    <button
                      key={skill.id}
                      type="button"
                      role="option"
                      aria-selected={isPinned}
                      title={
                        skill.description
                          ? `${skill.label || skill.name} (${cmdText})\n${skill.description}`
                          : `${skill.label || skill.name} (${cmdText})`
                      }
                      className={`composer-picker-option composer-skill-option${
                        isPinned ? ' is-selected' : ''
                      }`}
                      onClick={() => handleTogglePinSkillFromCatalog(skill)}
                    >
                      <span
                        className={`composer-skill-option-icon${isPinned ? ' is-pinned' : ''}`}
                        aria-hidden="true"
                      >
                        <Pin size={12} />
                      </span>
                      <div className="composer-picker-option-main">
                        <div className="composer-picker-option-title composer-skill-option-title">
                          <span className="ellipsis">{skill.label || skill.name}</span>
                          <span className="composer-picker-secondary-badge">{cmdText}</span>
                        </div>
                        {skill.description && (
                          <div className="composer-picker-option-desc composer-skill-option-desc">
                            {skill.description}
                          </div>
                        )}
                      </div>
                      {isPinned && <Check size={13} className="composer-picker-check" />}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="composer-picker-footer-hint">
              持久绑定当前会话 · 严格服从只读/审批权限锁 · 单轮模式请直接输入 /
            </div>
          </div>
        )}

        {/* Antigravity-style Compact Permission Mode Popover */}
        {modePopoverOpen && (
          <div
            className="composer-picker-popover composer-mode-popover"
            role="listbox"
            aria-label="切换会话权限模式"
          >
            {isAutoModeDegraded && (
              <div className="composer-mode-degraded-note" role="status">
                <Lock size={12} style={{ flexShrink: 0 }} />
                <span>{degradedModeReason}</span>
              </div>
            )}
            <div className="composer-picker-list">
              {COMPOSER_MODES.map((item, idx) => {
                const disabled =
                  (item.id === 'auto' && !canUseAutoMode) ||
                  (item.id === 'turbo' && !canUseTurboMode)
                const disabledReason =
                  item.id === 'turbo'
                    ? turboModeReason ?? '远端策略已禁用'
                    : autoModeReason ?? '远端策略已禁用'
                const selected = session.mode === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={disabled}
                    className={`composer-picker-option composer-mode-option tone-${item.tone}${
                      selected ? ' is-selected' : ''
                    }${idx === modeHighlightIdx ? ' is-highlighted' : ''}`}
                    onMouseEnter={() => setModeHighlightIdx(idx)}
                    onClick={() => selectPermissionMode(item.id)}
                  >
                    <span className={`composer-mode-option-icon tone-${item.tone}`}>
                      {renderModeIcon(item.id, 13)}
                    </span>
                    <div className="composer-picker-option-main">
                      <div className="composer-picker-option-title">
                        <span>{item.label}</span>
                      </div>
                      <span className="composer-picker-option-desc ellipsis">
                        {disabled ? disabledReason : item.shortDescription}
                      </span>
                    </div>
                    {selected && (
                      <Check size={13} className="composer-picker-check" aria-hidden="true" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Unified Plus Action Menu Popover (Codex / Antigravity style) */}
        {plusPopoverOpen && (
          <ComposerPlusMenu
            engine={session.engine}
            hasProject={Boolean(projectId)}
            vcsDirtyCount={vcsDirtyCount || vcsFiles.length}
            isPlanMode={session.mode === 'read-only'}
            onPickImages={() => fileInputRef.current?.click()}
            onTriggerAt={() => triggerTokenFromMenu('@')}
            onTriggerSlash={() => triggerTokenFromMenu('/')}
            onTriggerSkill={() => triggerTokenFromMenu(session.engine === 'codex' ? '$' : '/')}
            onInsertVcsChanges={vcsFiles.length > 0 ? handleInsertVcsChangesFromMenu : undefined}
            onTogglePlanMode={handleTogglePlanModeFromMenu}
            onCompactContext={onCompactContext ? () => void onCompactContext() : undefined}
            compactDisabled={isSending}
            isCompacting={isCompacting}
            onOpenSwitchEngine={onOpenSwitchEngine}
            switchDisabled={isSending || isCompacting}
            onExportMarkdown={() => onSlashCommand('export')}
            exportDisabled={!canExport}
            onClose={() => setOpenPopover(null)}
          />
        )}

        {/* Unified Floating @context / /command / $skill Autocomplete Palette */}
        {activeToken && (
          <ComposerCompletionPopup
            activeToken={activeToken}
            engine={session.engine}
            hasProject={Boolean(projectId)}
            atItems={atMentionItems}
            atLoading={atLoading}
            slashItems={slashPaletteItems}
            catalogLoading={catalogLoading}
            onRefreshCatalog={refreshComposerCatalog}
            onManagePromptTemplates={() => {
              setActiveToken(null)
              openSettingsTab('prompts')
            }}
            selectedIndex={selectedIndex}
            onSelectIndex={setSelectedIndex}
            onPickAtItem={applyAtItemSelection}
            onPickSlashItem={applySlashPaletteSelection}
            pinnedSkillName={pinnedSkill?.name ?? null}
            onTogglePinSkill={onPinnedSkillChange ? handleTogglePinSkillFromPopup : undefined}
            itemRefs={popupItemRefs}
          />
        )}

        {/* Antigravity-style Unified Frame: Context/Speed Cap + Embedded Follow-up Queue + Floating Composer Card */}
        <div
          className={`composer-frame${hasCap ? ' has-context-cap' : ''}${
            queuedItems.length > 0 ? ' has-queue' : ''
          }${queuedItems.length > 0 && queuePaused ? ' is-queue-paused' : ''}`}
        >
          {hasCap && (
            <div
              className="composer-context-cap"
              data-cap-mode={showTokenSpeedCap ? 'speed' : 'context'}
              aria-label={showTokenSpeedCap ? '当前会话 Token 输出速度' : '当前执行上下文'}
            >
              {showTokenSpeedCap ? (
                <ComposerTokenSpeedCap
                  sessionId={session.id}
                  engine={session.engine}
                  isSending={isSending}
                  source={tokenSpeedSource}
                  rateLimit={rateLimit}
                  totalOutputTokens={usage?.outputTokens ?? 0}
                  speedPopoverOpen={speedPopoverOpen}
                  onToggleSpeedPopover={toggleSpeedPopover}
                  onOpenGlobalUsage={onOpenGlobalUsage}
                />
              ) : (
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
                            <span
                              className={`statusbar-dot tone-${hostContext.tone}`}
                              aria-hidden="true"
                            />
                            <Radio size={11} strokeWidth={2} />
                          </>
                        ) : (
                          <Monitor size={12} strokeWidth={1.85} />
                        )}
                        <span className="ellipsis">{hostContext.label}</span>
                        <ChevronDown
                          size={11}
                          className="composer-cap-chevron"
                          aria-hidden="true"
                        />
                      </button>
                    ) : (
                      <span
                        className={`composer-cap-item composer-cap-host is-static tone-${hostContext.tone}`}
                        title={`当前执行主机：${hostContext.label}`}
                      >
                        {hostContext.isRemote ? (
                          <>
                            <span
                              className={`statusbar-dot tone-${hostContext.tone}`}
                              aria-hidden="true"
                            />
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

                  {project && project.vcsType !== 'none' && (() => {
                    const vcsLabel = project.vcsType.toUpperCase()
                    const displayLabel = resolvedVcsBranch || vcsLabel
                    const branchDetail = resolvedVcsBranch
                      ? `${vcsLabel} (${resolvedVcsBranch})`
                      : vcsLabel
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

                  {rateLimit &&
                    (rateLimit.primary ||
                      rateLimit.secondary ||
                      rateLimit.spendControlReached === true ||
                      rateLimit.ordinaryUsageAllowed === false ||
                      Boolean(rateLimit.groups?.some((g) => g.spendControlReached === true))) && (() => {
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
                      const engineLabel = session.engine === 'codex' ? 'Codex' : 'Antigravity'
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
                      const headLine = tipParts.length > 0 ? `${engineLabel} 配额：${tipParts.join(' · ')}` : `${engineLabel} 配额`
                      const tip = `${headLine}${
                        groupLines.length > 0 ? `\n${groupLines.join('\n')}` : ''
                      }${onOpenGlobalUsage ? '\n（点击查看用量与配额）' : ''}`
                      const inner = (
                        <>
                          <span
                            className={`composer-telemetry-dot engine-${session.engine}`}
                            aria-hidden="true"
                          />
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
                </>
              )}
            </div>
          )}

          {/* Collapsible Per-Session Follow-up Queue Bar (P7.2, integrated inside composer-frame) */}
          {queuedItems.length > 0 && (
            <div
              className={`composer-queue-bar${queuePaused ? ' is-paused' : ''}${
                queueCollapsed ? ' is-collapsed' : ''
              }`}
              role="region"
              aria-label="待发追问队列"
            >
              <div className="composer-queue-header">
                <button
                  type="button"
                  className="composer-queue-toggle"
                  aria-expanded={!queueCollapsed}
                  onClick={() => setQueueCollapsed((v) => !v)}
                >
                  {queueCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  <ListPlus size={12} className="composer-queue-icon" />
                  <strong>待发队列 ({queuedItems.length})</strong>
                  {queuePaused && (
                    <span className="composer-queue-paused-pill">
                      <AlertTriangle size={10} />
                      <span>已暂停</span>
                    </span>
                  )}
                </button>

                <div className="composer-queue-header-actions">
                  {queuePaused && onResumeQueue && (
                    <button
                      type="button"
                      className="composer-queue-resume-btn"
                      title="解除暂停并恢复队列自动发送"
                      onClick={() => void onResumeQueue()}
                    >
                      <Play size={10} fill="currentColor" />
                      <span>恢复自动发送</span>
                    </button>
                  )}
                  {onClearQueue && (
                    <button
                      type="button"
                      className="ghost composer-queue-clear-btn"
                      title="清空当前会话全部待发追问"
                      onClick={onClearQueue}
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>

              {queuePaused && (
                <div className="composer-queue-pause-banner" role="status">
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span className="ellipsis" title={queuePaused.reason}>
                    {queuePaused.reason}
                  </span>
                </div>
              )}

              {hasLostQueuedImages && !queueCollapsed && (
                <div className="composer-queue-lost-img-banner" role="status">
                  <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                  <span>
                    部分排队消息在刷新前包含内存图片，刷新后图片已失活（轻量文件路径已保留），请按需编辑或重新附加
                  </span>
                </div>
              )}

              {!queueCollapsed && (
                <div className="composer-queue-list">
                  {queuedItems.map((item, idx) => {
                    const isEditing = editingQueueItemId === item.id
                    const isModelEditing = modelEditingQueueItemId === item.id
                    const isInterrupting = interruptingQueueItemId === item.id
                    const attCount = item.attachments?.length ?? 0
                    const lostImgCount = attCount === 0 ? (item.lostImageCount ?? 0) : 0
                    const attTitle =
                      attCount > 0
                        ? item.attachments!.map((a) => a.fileName).join('、')
                        : undefined
                    const lostImgTitle =
                      lostImgCount > 0
                        ? `刷新前曾附带 ${lostImgCount} 张图片（${(item.lostImageNames ?? []).join('、') || '内存图片'}），刷新后已失活`
                        : undefined
                    const queueModelOption = resolveSelectedModelOption(
                      item.model ?? session.model,
                      models
                    )
                    const queueThoughtLevels = queueModelOption?.thoughtLevels ?? []
                    const queueModelLabel = item.model
                      ? resolveModelDisplay(item.model, models, session.engine).primary
                      : null
                    const queueEffortLabel = item.thoughtLevel
                      ? formatEffortLabel(item.thoughtLevel)
                      : null
                    const queueOverrideSummary = [queueModelLabel, queueEffortLabel]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <div
                        key={item.id}
                        className={`composer-queue-item${isEditing ? ' is-editing' : ''}${
                          isModelEditing ? ' has-model-picker' : ''
                        }`}
                      >
                        <div className="composer-queue-item-main">
                        <span className="composer-queue-index">#{idx + 1}</span>
                        {isEditing ? (
                          <div className="composer-queue-edit-wrap">
                            <textarea
                              className="composer-queue-edit-input"
                              rows={2}
                              autoFocus
                              value={editingQueueText}
                              aria-label={`编辑第 ${idx + 1} 条待发追问`}
                              onChange={(e) => setEditingQueueText(e.target.value)}
                              onCompositionStart={() => {
                                queueEditComposingRef.current = true
                              }}
                              onCompositionEnd={() => {
                                queueEditComposingRef.current = false
                              }}
                              onKeyDown={(e) => {
                                if (
                                  queueEditComposingRef.current ||
                                  e.nativeEvent.isComposing ||
                                  e.keyCode === 229
                                ) {
                                  return
                                }
                                if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  cancelEditingQueueItem()
                                } else if (
                                  e.key === 'Enter' &&
                                  (!e.shiftKey || e.ctrlKey || e.metaKey)
                                ) {
                                  e.preventDefault()
                                  commitEditingQueueItem(item)
                                }
                              }}
                            />
                            <div className="composer-queue-edit-actions">
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="保存修改 (Enter)"
                                aria-label="保存修改"
                                onClick={() => commitEditingQueueItem(item)}
                              >
                                <Check size={12} style={{ color: 'var(--green)' }} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                title="取消编辑 (Esc)"
                                aria-label="取消编辑"
                                onClick={cancelEditingQueueItem}
                              >
                                <X size={12} />
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div
                              className="composer-queue-item-body"
                              title={item.text || attTitle || lostImgTitle || ''}
                              onDoubleClick={() => startEditingQueueItem(item)}
                            >
                              {item.isSlashCommand && (
                                <span
                                  className="composer-queue-slash-badge"
                                  title="出队时将走工作台斜杠命令/防重入压缩路由"
                                >
                                  命令
                                </span>
                              )}
                              <span className="composer-queue-item-text">
                                {item.text ||
                                  (attCount > 0
                                    ? '（仅图片附件）'
                                    : lostImgCount > 0
                                      ? '（原图片附件刷新后已失活）'
                                      : '（文件路径引用）')}
                              </span>
                              {!item.isSlashCommand && queueOverrideSummary && (
                                <span
                                  className="composer-queue-model-badge"
                                  title={`该条出队时单独使用：${queueOverrideSummary}`}
                                >
                                  <Sparkles size={9} />
                                  <span>{queueOverrideSummary}</span>
                                </span>
                              )}
                              {attCount > 0 && (
                                <span
                                  className="composer-queue-att-badge"
                                  title={`附件：${attTitle}`}
                                >
                                  <Paperclip size={10} />
                                  <span>{attCount}</span>
                                </span>
                              )}
                              {lostImgCount > 0 && (
                                <span
                                  className="composer-queue-lost-badge"
                                  title={lostImgTitle}
                                >
                                  <AlertTriangle size={10} />
                                  <span>{lostImgCount} 图失活</span>
                                </span>
                              )}
                            </div>

                            <div className="composer-queue-item-actions">
                              {!item.isSlashCommand &&
                                onUpdateQueueItemOptions &&
                                models.length > 0 && (
                                  <button
                                    type="button"
                                    className={`icon-btn icon-btn-sm composer-queue-model-btn${
                                      item.model || item.thoughtLevel ? ' is-custom' : ''
                                    }${isModelEditing ? ' is-open' : ''}`}
                                    title="为该条追问单独指定模型或思考档"
                                    aria-label="指定队列项模型或思考档"
                                    aria-expanded={isModelEditing}
                                    onClick={() =>
                                      setModelEditingQueueItemId((cur) =>
                                        cur === item.id ? null : item.id
                                      )
                                    }
                                  >
                                    <Sparkles size={11} />
                                  </button>
                                )}
                              {supportsSteer && isSending && onSteerQueueItem && !item.isSlashCommand && (
                                <button
                                  type="button"
                                  className="composer-queue-steer-btn"
                                  disabled={
                                    isCompacting ||
                                    steeringQueueItemId !== null ||
                                    interruptingQueueItemId !== null
                                  }
                                  title="不中断当前正在执行的工具，将该条无损补充到当前回合（下一步推理生效）"
                                  aria-label="补充到当前回合"
                                  onClick={() => void onSteerQueueItem(item.id)}
                                >
                                  {steeringQueueItemId === item.id ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : (
                                    <CornerDownRight size={11} />
                                  )}
                                  <span>补充</span>
                                </button>
                              )}
                              {onInterruptAndSendQueueItem && (
                                <button
                                  type="button"
                                  className="composer-queue-cutin-btn"
                                  disabled={
                                    isCompacting ||
                                    steeringQueueItemId !== null ||
                                    interruptingQueueItemId !== null
                                  }
                                  title={
                                    isSending
                                      ? '中止当前生成并立即执行此条追问'
                                      : '立即执行此条追问'
                                  }
                                  aria-label={
                                    isSending ? '中止当前并立即发送' : '立即发送此条追问'
                                  }
                                  onClick={() => void onInterruptAndSendQueueItem(item.id)}
                                >
                                  {isInterrupting ? (
                                    <Loader2 size={11} className="spin" />
                                  ) : (
                                    <Zap size={11} />
                                  )}
                                  <span>{isSending ? '插队发' : '立即发'}</span>
                                </button>
                              )}
                              {onUpdateQueueItem && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm"
                                  title="编辑文本（保留原有附件）"
                                  aria-label="编辑队列项"
                                  onClick={() => startEditingQueueItem(item)}
                                >
                                  <Pencil size={11} />
                                </button>
                              )}
                              {onMoveQueueItem && (
                                <>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    disabled={idx === 0}
                                    title="上移"
                                    aria-label="上移队列项"
                                    onClick={() => onMoveQueueItem(idx, idx - 1)}
                                  >
                                    <ChevronUp size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    disabled={idx === queuedItems.length - 1}
                                    title="下移"
                                    aria-label="下移队列项"
                                    onClick={() => onMoveQueueItem(idx, idx + 1)}
                                  >
                                    <ChevronDown size={12} />
                                  </button>
                                </>
                              )}
                              {onRemoveQueueItem && (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm composer-queue-delete-btn"
                                  title="删除此条"
                                  aria-label="删除队列项"
                                  onClick={() => onRemoveQueueItem(item.id)}
                                >
                                  <Trash2 size={11} />
                                </button>
                              )}
                            </div>
                          </>
                        )}
                        </div>
                        {isModelEditing && onUpdateQueueItemOptions && !item.isSlashCommand && (
                          <div className="composer-queue-model-row">
                            <span className="composer-queue-model-row-label">出队模型</span>
                            <select
                              className="composer-queue-model-select"
                              aria-label={`选择第 ${idx + 1} 条追问模型`}
                              value={item.model ?? ''}
                              onChange={(e) => {
                                const nextModel = e.target.value || null
                                const nextOpt = resolveSelectedModelOption(
                                  nextModel ?? session.model,
                                  models
                                )
                                const nextLevels = nextOpt?.thoughtLevels ?? []
                                const keepThought =
                                  item.thoughtLevel && nextLevels.includes(item.thoughtLevel)
                                    ? item.thoughtLevel
                                    : null
                                onUpdateQueueItemOptions(item.id, {
                                  model: nextModel,
                                  thoughtLevel: keepThought
                                })
                              }}
                            >
                              <option value="">跟随会话模型</option>
                              {models.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label || m.id}
                                </option>
                              ))}
                            </select>
                            {queueThoughtLevels.length > 0 && (
                              <select
                                className="composer-queue-effort-select"
                                aria-label={`选择第 ${idx + 1} 条追问思考档`}
                                value={item.thoughtLevel ?? ''}
                                onChange={(e) =>
                                  onUpdateQueueItemOptions(item.id, {
                                    thoughtLevel: e.target.value || null
                                  })
                                }
                              >
                                <option value="">默认思考档</option>
                                {queueThoughtLevels.map((lvl) => (
                                  <option key={lvl} value={lvl}>
                                    {formatEffortLabel(lvl)}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button
                              type="button"
                              className="ghost composer-queue-model-done-btn"
                              onClick={() => setModelEditingQueueItemId(null)}
                            >
                              完成
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Main Floating Composer Card */}
          <div
            className={`composer-card ${isDragging ? 'is-dragging' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
          {isDragging && (
            <div className="composer-drop-overlay">
              <Upload size={16} />
              <span>
                {dragOverlayMode === 'chat-file'
                  ? '松开鼠标将文件引用添加到输入框'
                  : dragOverlayMode === 'chat-text'
                    ? '松开鼠标将内容添加到输入框'
                    : '松开鼠标添加图片附件或本地文件（非图片自动转为路径引用）'}
              </span>
            </div>
          )}

          {/* Live Compacting / Aborting / First-turn Generating Status Strip (omitted when telemetry cap + bottom stop/queue already cover active streaming) */}
          {(isCompacting || (isSending && (aborting || !showTokenSpeedCap))) && (
            <div className="composer-status-strip" role="status">
              <div className="composer-status-strip-main">
                <Loader2 size={12} className="spin composer-status-spinner" />
                <span className="ellipsis">
                  {isSending
                    ? aborting
                      ? '正在中断生成…'
                      : onEnqueue
                        ? '正在生成中 · 可继续输入并加入待发队列（Shift+Enter 换行）'
                        : '正在生成中 · 点击停止可中断（Enter 可继续起草换行）'
                    : '正在压缩上下文并生成 Checkpoint…'}
                </span>
              </div>
              {isSending && (
                <div className="composer-status-stop-group">
                  {!aborting && (
                    <button
                      type="button"
                      className="composer-status-stop-btn"
                      disabled={aborting}
                      onClick={() => void handleAbortClick()}
                    >
                      <Square size={10} fill="currentColor" />
                      <span>停止</span>
                    </button>
                  )}
                  {onForceStop && (
                    <button
                      type="button"
                      className="composer-status-force-stop-btn"
                      title="软取消无响应时强杀底层 CLI 进程树并清理运行锁（二次确认）"
                      onClick={() => void onForceStop()}
                    >
                      <span>强杀进程</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Active Edit-Resend Mode Strip (clears target & subsequent history on send) */}
          {editResendState && (
            <div className="composer-edit-resend-strip" role="status">
              <div className="composer-edit-resend-strip-main">
                <span className="composer-edit-resend-strip-icon" aria-hidden="true">
                  <CornerUpLeft size={12} />
                </span>
                <strong>编辑重发</strong>
                <span className="composer-edit-resend-strip-desc ellipsis">
                  {isSending
                    ? '正在停止当前思考，完成后即可确认重发'
                    : editResendState.followingCount > 0
                      ? `发送后将清除该消息及后续 ${editResendState.followingCount} 条聊天记录并重新生成`
                      : '发送后将替换该历史消息并重新生成'}
                </span>
              </div>
              {onCancelEditResend && (
                <button
                  type="button"
                  className="composer-edit-resend-strip-clear"
                  title="退出编辑重发模式并恢复原草稿"
                  aria-label="取消编辑重发"
                  onClick={onCancelEditResend}
                >
                  <X size={11} />
                  <span>取消</span>
                </button>
              )}
            </div>
          )}

          {/* Persistent Always-on Skill Strip (survives across turns; obeys permission lock) */}
          {pinnedSkill && (
            <div className="composer-pinned-skill-strip" role="status">
              <div className="composer-collab-strip-main">
                <span className="composer-pinned-skill-icon" aria-hidden="true">
                  <Pin size={12} />
                </span>
                <strong>常驻技能</strong>
                <code className="composer-pinned-skill-cmd">{pinnedSkillCommand}</code>
                {session.mode === 'read-only' && (
                  <span className="composer-pinned-skill-lock-tag is-readonly">
                    <Lock size={10} aria-hidden="true" />
                    <span>受只读锁约束</span>
                  </span>
                )}
                {session.mode === 'approve-edits' && (
                  <span className="composer-pinned-skill-lock-tag">
                    <Hand size={10} aria-hidden="true" />
                    <span>服从审批锁</span>
                  </span>
                )}
                {pinnedSkill.description && (
                  <span className="composer-collab-strip-desc ellipsis">
                    {pinnedSkill.description}
                  </span>
                )}
              </div>
              {onPinnedSkillChange && (
                <button
                  type="button"
                  className="composer-collab-strip-clear"
                  title={`解除常驻技能 ${pinnedSkillCommand}`}
                  aria-label="解除常驻技能"
                  onClick={() => void onPinnedSkillChange(null)}
                >
                  <X size={11} />
                  <span>解除</span>
                </button>
              )}
            </div>
          )}

          {/* Pending Diff Review Comments Quick Strip (P9.1) */}
          {diffReviewCommentCount > 0 &&
            (onInsertDiffReviewComments || onSendDiffReviewComments) && (
              <div
                className="composer-diff-review-bar"
                role="region"
                aria-label="待发 Diff 审阅批注"
              >
                <span className="composer-diff-review-label">
                  <ListChecks size={12} />
                  <span>当前项目有 {diffReviewCommentCount} 条待发 Diff 审阅批注</span>
                </span>
                <div className="composer-diff-review-actions">
                  {onInsertDiffReviewComments && (
                    <button
                      type="button"
                      className="ghost"
                      onClick={onInsertDiffReviewComments}
                    >
                      汇总插入输入框
                    </button>
                  )}
                  {onSendDiffReviewComments && (
                    <button
                      type="button"
                      className="primary"
                      disabled={isSending || isCompacting}
                      onClick={onSendDiffReviewComments}
                    >
                      一键发送
                    </button>
                  )}
                </div>
              </div>
            )}

          {/* Per-session Prompt Stash Pills (P9.3, independent from AgentQuestionDock) */}
          {stashedItems.length > 0 && (onPopStashItem || onRemoveStashItem) && (
            <div
              className="composer-stash-bar"
              role="region"
              aria-label="Prompt 暂存箱"
              data-testid="composer-stash-bar"
            >
              <span className="composer-stash-label">
                <Archive size={11} />
                <span>
                  暂存箱 ({stashedItems.length}/{MAX_STASH_ITEMS_PER_SESSION})
                </span>
              </span>
              <div className="composer-stash-list">
                {stashedItems.map((item) => {
                  const liveAtts = item.attachments?.length ?? 0
                  const lostImgs = liveAtts === 0 ? (item.lostImageCount ?? 0) : 0
                  const fileRefCount = item.fileRefs?.length ?? 0
                  const preview = buildPromptStashPreview(item)
                  const tooltipParts = [
                    `点击恢复草稿：${item.text.trim() ? item.text.slice(0, 160) : preview}`,
                    liveAtts > 0 ? `含 ${liveAtts} 个附件` : null,
                    lostImgs > 0
                      ? `刷新前曾附带 ${lostImgs} 张图片（${(item.lostImageNames ?? []).join('、') || '内存图片'}），刷新后已失活`
                      : null,
                    fileRefCount > 0 ? `文件引用：${item.fileRefs!.join('、')}` : null
                  ].filter(Boolean)
                  return (
                    <div key={item.id} className="composer-stash-pill">
                      <button
                        type="button"
                        className="composer-stash-pop-btn"
                        title={tooltipParts.join('\n')}
                        onClick={() => onPopStashItem?.(item.id)}
                      >
                        <span className="composer-stash-preview ellipsis">{preview}</span>
                        {liveAtts > 0 && (
                          <span className="composer-stash-badge" title={`含 ${liveAtts} 个附件`}>
                            <Paperclip size={10} />
                            <span>{liveAtts}</span>
                          </span>
                        )}
                        {lostImgs > 0 && (
                          <span
                            className="composer-stash-badge is-warn"
                            title="刷新前曾含图片，已失活"
                          >
                            <AlertTriangle size={10} />
                            <span>{lostImgs}</span>
                          </span>
                        )}
                        {liveAtts === 0 && lostImgs === 0 && fileRefCount > 0 && (
                          <span className="composer-stash-badge" title={`含 ${fileRefCount} 个文件引用`}>
                            <FileCode2 size={10} />
                            <span>{fileRefCount}</span>
                          </span>
                        )}
                      </button>
                      {onRemoveStashItem && (
                        <button
                          type="button"
                          className="composer-stash-remove-btn"
                          title="删除此条暂存"
                          aria-label="删除暂存草稿"
                          onClick={() => onRemoveStashItem(item.id)}
                        >
                          <X size={10} />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Quoted Chat Selection Cards (Codex-style "Add to chat") */}
          {quotes.length > 0 && (
            <div className="composer-quotes-bar" aria-label="已引用的聊天内容">
              <div className="composer-quotes-header">
                <span className="composer-quotes-label">
                  <CornerDownRight size={11} />
                  <span>{quotes.length > 1 ? `已引用 ${quotes.length} 段对话内容` : '已引用对话内容'}</span>
                </span>
                {quotes.length > 1 && onClearQuotes && (
                  <button
                    type="button"
                    className="composer-quotes-clear"
                    title="清空全部引用"
                    onClick={onClearQuotes}
                  >
                    清空全部
                  </button>
                )}
              </div>
              <div className="composer-quotes-list">
                {quotes.map((q) => (
                  <div key={q.id} className="composer-quote-card" title={q.text}>
                    <span className="composer-quote-badge">{formatQuoteRoleLabel(q)}</span>
                    <span className="composer-quote-preview">{buildQuotePreview(q.text)}</span>
                    {onRemoveQuote && (
                      <button
                        type="button"
                        className="composer-quote-remove"
                        title="移除该引用"
                        aria-label="移除该引用"
                        onClick={() => onRemoveQuote(q.id)}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Staged Image Thumbnails & Referenced @file Chips */}
          {(attachments.length > 0 || stagingCount > 0 || referencedFiles.length > 0) && (
            <div className="composer-chips-bar">
              {stagingCount > 0 && (
                <div
                  className="composer-attachment-chip composer-attachment-staging"
                  role="status"
                  aria-live="polite"
                >
                  <Loader2 size={13} className="spin composer-status-spinner" />
                  <span>
                    {stagingCount > 1 ? `加载附件中… (${stagingCount})` : '加载附件中…'}
                  </span>
                </div>
              )}

              {attachments.map((att) => {
                const thumb = previewUrls[att.id]
                const compactThumbOnly = shouldHideAttachmentChipName(att.fileName, Boolean(thumb))
                const tooltipSuffix = att.fileName
                  ? `：${att.fileName} (${formatHandoffBytes(att.size)})`
                  : ` (${formatHandoffBytes(att.size)})`
                return (
                  <div
                    key={att.id}
                    className={`composer-attachment-chip${compactThumbOnly ? ' is-thumb-only' : ''}`}
                    title={
                      att.fileName
                        ? `${att.fileName} (${formatHandoffBytes(att.size)})`
                        : `粘贴的图片 (${formatHandoffBytes(att.size)})`
                    }
                  >
                    <button
                      type="button"
                      className="composer-attachment-preview-trigger"
                      disabled={!thumb}
                      title={thumb ? `点击查看大图${tooltipSuffix}` : att.fileName || '附件'}
                      aria-label={att.fileName ? `查看大图 ${att.fileName}` : '查看大图'}
                      onClick={() => {
                        if (thumb) setLightboxAttachmentId(att.id)
                      }}
                    >
                      {thumb ? (
                        <img
                          src={thumb}
                          alt={att.fileName || '图片附件'}
                          className="composer-attachment-thumb"
                        />
                      ) : att.mimeType.startsWith('image/') ? (
                        <ImagePlus size={14} className="composer-attachment-fallback-icon" />
                      ) : (
                        <Paperclip size={14} className="composer-attachment-fallback-icon" />
                      )}
                      {!compactThumbOnly && (
                        <span className="ellipsis composer-attachment-name">{att.fileName}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      className={
                        compactThumbOnly
                          ? 'composer-attachment-remove'
                          : 'icon-btn icon-btn-sm composer-attachment-remove'
                      }
                      title="移除附件"
                      aria-label={att.fileName ? `移除附件 ${att.fileName}` : '移除图片附件'}
                      onClick={(e) => {
                        e.stopPropagation()
                        onRemoveAttachment(att.id)
                      }}
                    >
                      <X size={compactThumbOnly ? 11 : 12} strokeWidth={compactThumbOnly ? 2.4 : 2} />
                    </button>
                  </div>
                )
              })}

              {referencedFiles.map((relPath) => (
                <div key={relPath} className="composer-file-chip-wrap" title={relPath}>
                  <button
                    type="button"
                    className="composer-file-chip"
                    title={`点击在右侧工作台预览 ${relPath}`}
                    onClick={() => onOpenFilePreview?.(relPath)}
                  >
                    <FileCode2 size={12} />
                    <span>{splitRelPath(relPath).fileName}</span>
                  </button>
                  <button
                    type="button"
                    className="composer-file-chip-remove"
                    title={`移除引用 @${relPath}`}
                    aria-label={`移除引用 ${relPath}`}
                    onClick={() => onChange(removeReferencedFileFromText(value, relPath))}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Auto-growing Borderless Textarea with Antigravity-style inline token highlight overlay */}
          <div
            ref={editorShellRef}
            className={`composer-editor-shell${hasInlineHighlights ? ' has-inline-highlights' : ''}${
              isComposing ? ' is-composing' : ''
            }`}
          >
            {hasInlineHighlights && (
              <div
                ref={backdropRef}
                className="composer-textarea-backdrop"
                aria-hidden="true"
              >
                {promptSegments.map((seg) =>
                  seg.kind === 'text' ? (
                    <React.Fragment key={seg.start}>{seg.text}</React.Fragment>
                  ) : (
                    <span
                      key={seg.start}
                      className={`composer-inline-token composer-inline-token-${seg.kind}`}
                    >
                      {seg.text}
                    </span>
                  )
                )}
                {normalizedPromptValue.endsWith('\n') ? '\u200b' : null}
              </div>
            )}
            <textarea
              ref={textareaRef}
              rows={1}
              className="composer-textarea"
              placeholder={
                isSending
                  ? effectiveRunningMode === 'steer' && canUseSteerAction
                    ? canUseEnqueueAction
                      ? '正在生成中，输入补充指令注入当前回合（Alt+Enter 加入队列，Shift+Enter 换行）…'
                      : '正在生成中，输入补充指令注入当前回合（Shift+Enter 换行）…'
                    : canUseEnqueueAction
                      ? canUseSteerAction
                        ? '正在生成中，输入追问加入待发队列（Alt+Enter 补充当前轮，Shift+Enter 换行）…'
                        : '正在生成中，可继续输入追问并加入待发队列（Shift+Enter 换行）…'
                      : '正在生成中，可提前起草下一条指令…'
                  : quotes.length > 0
                    ? '针对以上引用内容继续提问或下达指令…（Enter 发送，Shift+Enter 换行）'
                    : `给 ${session.engine === 'agy' ? 'Antigravity' : 'Codex'} 发送指令…  @ 引用文件与规则 · / 命令与技能 · $ 技能 · 粘贴图片`
              }
              value={value}
              onChange={handleTextChange}
              onPaste={onPaste}
              onDragStart={() => {
                isInternalTextareaDragRef.current = true
              }}
              onDragEnd={() => {
                isInternalTextareaDragRef.current = false
              }}
              onScroll={() => {
                syncBackdropMetrics()
                syncBackdropScroll()
              }}
              onSelect={() => {
                syncBackdropMetrics()
                syncBackdropScroll()
              }}
              onFocusCapture={() => {
                syncTextareaLayout(true)
              }}
              onFocus={() => {
                if (openPopover) setOpenPopover(null)
              }}
              onClick={(e) => {
                if (openPopover) setOpenPopover(null)
                browsingHistoryUneditedRef.current = false
                updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)
                syncBackdropScroll()
              }}
              onKeyUp={(e) => {
                syncBackdropScroll()
                if (composingRef.current) return
                if (
                  e.key === 'ArrowLeft' ||
                  e.key === 'ArrowRight' ||
                  e.key === 'Home' ||
                  e.key === 'End' ||
                  (!activeToken && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
                ) {
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                    browsingHistoryUneditedRef.current = false
                  }
                  updateCaretToken(value, e.currentTarget.selectionStart ?? value.length)
                }
              }}
              onBlur={() => {
                composingRef.current = false
                setIsComposing(false)
              }}
              onCompositionStart={() => {
                composingRef.current = true
                setIsComposing(true)
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false
                setIsComposing(false)
                updateCaretToken(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          {/* Hidden File Picker for Images & Local Files (non-image files auto-degrade to path references) */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              const picked = e.target.files ? [...e.target.files] : []
              if (picked.length > 0) handleIncomingLocalFiles(picked)
              e.target.value = ''
            }}
          />

          {/* Bottom Micro-Toolbar (Codex / Antigravity-inspired clean inline triggers) */}
          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              {/* Unified + Action Menu (Image / @Context / /Commands / Skills / Plan Mode) */}
              <button
                type="button"
                className={`composer-tool-btn composer-tool-icon composer-plus-btn${
                  plusPopoverOpen ? ' active' : ''
                }`}
                aria-haspopup="menu"
                aria-expanded={plusPopoverOpen}
                aria-label="添加图片、引用上下文或快捷操作"
                title="添加图片、引用文件 (@)、命令与技能 (/)、规划模式"
                onClick={togglePlusPopover}
              >
                <Plus size={15} strokeWidth={2.1} />
              </button>

              {/* Inline Engine Trigger (direct switch on empty session; handoff switch after first turn) */}
              {(canSwitchEngineDirectly || onOpenSwitchEngine) && (
                <button
                  type="button"
                  className={`composer-picker-trigger composer-engine-trigger engine-${session.engine}${
                    enginePopoverOpen ? ' open' : ''
                  }`}
                  aria-haspopup={canSwitchEngineDirectly ? 'listbox' : 'dialog'}
                  aria-expanded={canSwitchEngineDirectly ? enginePopoverOpen : undefined}
                  disabled={isSending || isCompacting}
                  title={
                    canSwitchEngineDirectly
                      ? `切换引擎（当前：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}，首条消息前可直接更改）`
                      : `当前引擎：${session.engine === 'agy' ? 'Antigravity' : 'Codex'}（点击通过交接包切换引擎）`
                  }
                  onClick={toggleEnginePopover}
                >
                  <span className="composer-engine-dot" aria-hidden="true" />
                  <span className="composer-picker-primary">
                    {session.engine === 'agy' ? 'AGY' : 'Codex'}
                  </span>
                  {canSwitchEngineDirectly ? (
                    <ChevronDown
                      size={11}
                      className={`composer-picker-chevron${enginePopoverOpen ? ' open' : ''}`}
                      aria-hidden="true"
                    />
                  ) : (
                    <ArrowLeftRight size={11} className="composer-picker-chevron" aria-hidden="true" />
                  )}
                </button>
              )}

              {/* Inline Model Picker Trigger */}
              <button
                type="button"
                className={`composer-picker-trigger composer-model-trigger${
                  modelPopoverOpen ? ' open' : ''
                }${modelPendingNextTurn ? ' is-next-turn-pending' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={modelPopoverOpen}
                title={
                  `切换模型（当前：${session.model ?? `默认模型 (${session.engine.toUpperCase()})`}` +
                  (session.engine === 'codex' && reasoningSummary
                    ? ` · 思考摘要：${formatReasoningSummaryLabel(reasoningSummary)}`
                    : '') +
                  (modelPendingNextTurn ? ' · 已切换，将在下一回合生效' : '') +
                  '）'
                }
                onClick={toggleModelPopover}
              >
                {session.model ? (
                  <ModelBrandIcon brand={modelTriggerBrand} size={13} />
                ) : (
                  <Sparkles
                    size={13}
                    className={`composer-model-sparkle ${session.engine}`}
                    aria-hidden="true"
                  />
                )}
                <span className="composer-picker-primary ellipsis">{modelDisplay.primary}</span>
                {modelDisplay.secondary &&
                  !((canSwitchEngineDirectly || onOpenSwitchEngine) && modelDisplay.isDefault) && (
                    <span className="composer-picker-secondary">{modelDisplay.secondary}</span>
                  )}
                {modelPendingNextTurn && (
                  <span
                    className="composer-model-next-turn-badge"
                    title="当前回合继续使用原模型，新模型将在下一回合生效"
                  >
                    下回合生效
                  </span>
                )}
                <ChevronDown
                  size={12}
                  className={`composer-picker-chevron${modelPopoverOpen ? ' open' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {/* Lightweight Codex Service Tier Quick Switcher (shown when model exposes serviceTiers) */}
              {session.engine === 'codex' &&
                onServiceTierChange &&
                (() => {
                  const { tiers, defaultServiceTier } = resolveModelServiceTiers(
                    session.model,
                    models
                  )
                  if (tiers.length === 0) return null
                  const activeTier = tiers.find((t) => t.id === serviceTier) ?? null
                  const isHighCost = isHighCostServiceTier(serviceTier, activeTier?.name)
                  const tierLabel = serviceTier
                    ? formatServiceTierLabel(serviceTier, tiers)
                    : '默认速度'
                  const cycleOrder: Array<string | null> = [null, ...tiers.map((t) => t.id)]
                  const curIdx = cycleOrder.indexOf(serviceTier ?? null)
                  const nextTier = cycleOrder[(curIdx + 1) % cycleOrder.length] ?? null
                  return (
                    <button
                      type="button"
                      className={`composer-picker-trigger composer-tier-trigger${
                        serviceTier ? ' is-active' : ''
                      }${isHighCost ? ' is-high-cost' : ''}`}
                      title={
                        [
                          `Codex 速度档位：${tierLabel}${
                            !serviceTier && defaultServiceTier ? `（${defaultServiceTier}）` : ''
                          }`,
                          activeTier?.description ?? '',
                          isHighCost ? '高消耗提示：高速档位会加速额度与消费消耗' : '',
                          '点击快速切换档位（或在模型面板精细调整）'
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      }
                      aria-label={`切换 Codex 速度档位（当前：${tierLabel}）`}
                      onClick={() => void onServiceTierChange(nextTier)}
                    >
                      <Zap size={11} aria-hidden="true" />
                      <span className="composer-tier-label">{tierLabel}</span>
                    </button>
                  )
                })()}

              {/* Lightweight Always-on Skill Selector (single-turn modes live under / completion) */}
              {onPinnedSkillChange && (
                <button
                  type="button"
                  className={`composer-picker-trigger composer-skill-trigger${
                    pinnedSkill ? ' has-pinned-skill' : ''
                  }${skillPopoverOpen ? ' open' : ''}`}
                  aria-haspopup="dialog"
                  aria-expanded={skillPopoverOpen}
                  title={
                    pinnedSkill
                      ? `常驻技能：${pinnedSkillCommand} · 点击切换或解除`
                      : '设置当前会话常驻技能（单轮模式请直接输入 /）'
                  }
                  onClick={toggleSkillPopover}
                >
                  <Pin size={12} aria-hidden="true" />
                  <span className="composer-skill-label">
                    {pinnedSkill ? pinnedSkill.label || pinnedSkill.name : '技能'}
                  </span>
                </button>
              )}
            </div>

            <div className="composer-toolbar-right">
              {/* Compact Inline Permission Mode Trigger (Antigravity-style) */}
              <button
                type="button"
                className={`composer-picker-trigger composer-mode-trigger tone-${modeMeta.tone}${
                  isAutoModeDegraded ? ' is-degraded' : ''
                }${modePopoverOpen ? ' open' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={modePopoverOpen}
                title={
                  isAutoModeDegraded
                    ? `权限模式：${modeMeta.label}（${degradedModeReason}，点击可切换）`
                    : `权限模式：${modeMeta.label}（${modeMeta.shortDescription}，点击切换）`
                }
                onClick={toggleModePopover}
              >
                {renderModeIcon(session.mode, 13)}
                <span className="composer-picker-primary">{modeMeta.label}</span>
                {isAutoModeDegraded && (
                  <span className="composer-mode-degraded-badge">
                    <Lock size={10} aria-hidden="true" />
                    <span>降级锁定</span>
                  </span>
                )}
                <ChevronDown
                  size={11}
                  className={`composer-picker-chevron${modePopoverOpen ? ' open' : ''}`}
                  aria-hidden="true"
                />
              </button>

              {/* Session-Level Context Window & Usage Pill */}
              <button
                type="button"
                className={`composer-context-pill ${contextSeverity} ${contextPopoverOpen ? 'open' : ''}`}
                title={contextTooltip}
                onClick={toggleContextPopover}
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
                <span className="composer-context-text">{contextPillLabel}</span>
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
                  className={`composer-compact-quick-btn${isCompacting ? ' is-compacting' : ''}`}
                  disabled={isSending || isCompacting}
                  title={
                    isCompacting
                      ? '正在压缩上下文并生成 Checkpoint…'
                      : '上下文接近上限，一键压缩释放窗口 (/compact)'
                  }
                  onClick={() => void onCompactContext()}
                >
                  {isCompacting ? <Loader2 size={12} className="spin" /> : <Minimize2 size={12} />}
                  <span className="composer-compact-label">{isCompacting ? '压缩中…' : '压缩'}</span>
                </button>
              )}

              {onStashDraft && !editResendState && (
                <button
                  type="button"
                  className="composer-hint-btn composer-stash-trigger"
                  disabled={!hasStashableContent || stagingCount > 0}
                  title={
                    stashedItems.length >= MAX_STASH_ITEMS_PER_SESSION
                      ? `暂存箱已满（${stashedItems.length}/${MAX_STASH_ITEMS_PER_SESSION}），请先恢复或删除旧暂存`
                      : hasStashableContent
                        ? `暂存当前草稿到暂存箱（保留缩进与附件，当前 ${stashedItems.length}/${MAX_STASH_ITEMS_PER_SESSION}）`
                        : '输入草稿或添加附件后可一键暂存'
                  }
                  aria-label="暂存当前草稿"
                  onClick={onStashDraft}
                >
                  <Archive size={11} />
                  <span>暂存</span>
                </button>
              )}

              {isSending ? (
                <div className="composer-running-actions">
                  {canSubmitBtw ? (
                    <button
                      type="button"
                      className="composer-send-btn composer-btw-btn"
                      title={
                        sendOnEnter
                          ? '在右侧侧聊窗口直接回复 (/btw) (Enter) · 不打断主线且不走插队'
                          : '在右侧侧聊窗口直接回复 (/btw) (Ctrl+Enter) · 不打断主线且不走插队'
                      }
                      aria-label="在右侧侧聊窗口回复"
                      data-testid="composer-btw-btn"
                      onClick={() => {
                        setOpenPopover(null)
                        setActiveToken(null)
                        void onBtwSubmit?.()
                      }}
                    >
                      <MessagesSquare size={14} />
                    </button>
                  ) : (
                    <>
                  {canSwitchRunningMode && !isCompacting && (
                    <div
                      className="composer-running-mode-switch"
                      role="radiogroup"
                      aria-label="运行中发送方式"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveRunningMode === 'steer'}
                        className={`composer-running-mode-option is-steer${
                          effectiveRunningMode === 'steer' ? ' is-active' : ''
                        }`}
                        title="补充当前轮 · 不中断正在执行的工具，下一步推理生效"
                        aria-label="切换为补充当前轮"
                        onClick={() => selectRunningSendMode('steer')}
                      >
                        <CornerDownRight size={12} aria-hidden="true" />
                        {effectiveRunningMode === 'steer' && (
                          <span className="composer-running-mode-label">补充</span>
                        )}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveRunningMode === 'enqueue'}
                        className={`composer-running-mode-option is-enqueue${
                          effectiveRunningMode === 'enqueue' ? ' is-active' : ''
                        }`}
                        title="加入队列 · 等待本轮完整结束后开启下一轮"
                        aria-label="切换为加入队列"
                        onClick={() => selectRunningSendMode('enqueue')}
                      >
                        <ListPlus size={12} aria-hidden="true" />
                        {effectiveRunningMode === 'enqueue' && (
                          <span className="composer-running-mode-label">队列</span>
                        )}
                      </button>
                    </div>
                  )}
                  {!editResendState && effectiveRunningMode === 'steer' && canUseSteerAction && (
                    <button
                      type="button"
                      className="composer-send-btn composer-steer-btn"
                      disabled={!canSteer}
                      title={
                        isCompacting
                          ? '正在压缩上下文，点击后将自动转入压缩后待发队列'
                          : steeringInFlight
                            ? '正在将补充指令注入当前回合…'
                            : stagingCount > 0
                              ? '正在暂存图片附件，请稍候完成后补充'
                              : !hasQueueableContent
                                ? '补充当前轮：输入补充约束或纠偏指令，不打断正在执行的工具，下一步推理生效'
                                : sendOnEnter
                                  ? `补充当前轮 (Enter / Ctrl+Enter) · 不中断正在执行的工具，下一步推理生效${canUseEnqueueAction ? '；Alt+Enter 加入队列' : ''}`
                                  : `补充当前轮 (Ctrl+Enter) · 不中断正在执行的工具，下一步推理生效${canUseEnqueueAction ? '；Alt+Enter 加入队列' : ''}`
                      }
                      aria-label="补充当前轮"
                      onClick={() => dispatchSteerOrSlashQueue()}
                    >
                      {steeringInFlight ? (
                        <Loader2 size={14} className="spin" />
                      ) : (
                        <CornerDownRight size={14} />
                      )}
                    </button>
                  )}
                  {!editResendState && effectiveRunningMode === 'enqueue' && canUseEnqueueAction && (
                    <button
                      type="button"
                      className="composer-send-btn composer-enqueue-btn"
                      disabled={!canEnqueue}
                      title={
                        stagingCount > 0
                          ? '正在暂存图片附件，请稍候完成后加入队列'
                          : !hasQueueableContent
                            ? '加入队列：输入追问内容或添加图片后可一键加入待发队列'
                            : canUseSteerAction
                              ? sendOnEnter
                                ? '加入队列 (Enter / Ctrl+Enter) · 等待本轮完整结束后开启下一轮；Alt+Enter 补充当前轮'
                                : '加入队列 (Ctrl+Enter) · 等待本轮完整结束后开启下一轮；Alt+Enter 补充当前轮'
                              : sendOnEnter
                                ? '加入队列 (Enter / Ctrl+Enter) · 当前引擎暂不支持运行中无损补充，将等待本轮结束后自动发送'
                                : '加入队列 (Ctrl+Enter) · 当前引擎暂不支持运行中无损补充，将等待本轮结束后自动发送'
                      }
                      aria-label="加入待发队列"
                      onClick={() => void onEnqueue?.()}
                    >
                      <ListPlus size={14} />
                    </button>
                  )}
                    </>
                  )}
                  <button
                    type="button"
                    className={`composer-send-btn stop${aborting ? ' is-aborting' : ''}`}
                    disabled={aborting}
                    title={aborting ? '正在中断生成…' : '停止生成'}
                    aria-label={aborting ? '正在中断生成' : '停止生成'}
                    onClick={() => void handleAbortClick()}
                  >
                    {aborting ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Square size={12} fill="currentColor" />
                    )}
                  </button>
                </div>
              ) : canSubmitBtw ? (
                <button
                  type="button"
                  className="composer-send-btn composer-btw-btn"
                  title={
                    sendOnEnter
                      ? '在右侧侧聊窗口直接回复 (/btw) (Enter) · 不打断主线且不走插队'
                      : '在右侧侧聊窗口直接回复 (/btw) (Ctrl+Enter) · 不打断主线且不走插队'
                  }
                  aria-label="在右侧侧聊窗口回复"
                  data-testid="composer-btw-btn"
                  onClick={() => {
                    setOpenPopover(null)
                    setActiveToken(null)
                    void onBtwSubmit?.()
                  }}
                >
                  <MessagesSquare size={14} />
                </button>
              ) : isCompacting && !editResendState && (canUseSteerAction || canUseEnqueueAction) ? (
                <button
                  type="button"
                  className={`composer-send-btn ${canUseSteerAction ? 'composer-steer-btn' : 'composer-enqueue-btn'}`}
                  disabled={canUseSteerAction ? !canSteer : !canEnqueue}
                  title="正在压缩上下文，点击后消息将在压缩完成后自动发送"
                  aria-label="压缩完成后自动发送"
                  onClick={() => {
                    if (canUseSteerAction) {
                      void onSteer?.()
                    } else {
                      void onEnqueue?.()
                    }
                  }}
                >
                  {canUseSteerAction ? <CornerDownRight size={14} /> : <ListPlus size={14} />}
                </button>
              ) : (onSendAndMoveOn || (onCompactAndSend && hasConversation)) && !editResendState ? (
                <div className="composer-send-group">
                  {compactAndSendHint.recommended && onCompactAndSend && canSend && (
                    <button
                      type="button"
                      className="composer-compact-send-btn"
                      disabled={!canSend}
                      title={
                        compactAndSendHint.reason === 'high-context'
                          ? `当前上下文已达 ${contextPct}%，点击先压缩上下文再自动发送（压缩失败保留草稿与附件）`
                          : '当前会话闲置较久，点击先压缩上下文再自动发送（压缩失败保留草稿与附件）'
                      }
                      aria-label="压缩并发送"
                      onClick={() => {
                        setOpenPopover(null)
                        void onCompactAndSend()
                      }}
                    >
                      <Minimize2 size={12} />
                      <span>压缩并发送</span>
                    </button>
                  )}
                  <div className="composer-send-split" data-testid="composer-send-split">
                    <button
                      type="button"
                      className="composer-send-btn is-split-main"
                      disabled={!canSend}
                      title={
                        stagingCount > 0
                          ? '正在暂存图片附件，请稍候完成后发送'
                          : isCompacting || isCompactAndSending
                            ? '正在压缩上下文，完成后方可发送'
                            : sendOnEnter
                              ? '发送 (Enter) · Ctrl+Shift+Enter 发送并切下一待处理会话'
                              : '发送 (Ctrl+Enter) · Ctrl+Shift+Enter 发送并切下一待处理会话'
                      }
                      aria-label="发送消息"
                      onClick={() => {
                        setOpenPopover(null)
                        void onSend()
                      }}
                    >
                      <ArrowUp size={16} strokeWidth={2.4} />
                    </button>
                    <button
                      type="button"
                      className={`composer-send-split-caret${sendPopoverOpen ? ' is-open' : ''}`}
                      disabled={!canSend}
                      aria-haspopup="menu"
                      aria-expanded={sendPopoverOpen}
                      aria-label="更多发送选项"
                      title="更多发送方式（发送并切下一待处理会话 / 压缩并发送）"
                      onClick={() => {
                        setActiveToken(null)
                        setOpenPopover((cur) => (cur === 'send' ? null : 'send'))
                      }}
                    >
                      <ChevronDown size={11} />
                    </button>
                    {sendPopoverOpen && (
                      <div
                        className="composer-send-menu"
                        role="menu"
                        aria-label="发送选项"
                        data-testid="composer-send-menu"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          className="composer-send-menu-item"
                          disabled={!canSend}
                          onClick={() => {
                            setOpenPopover(null)
                            void onSend()
                          }}
                        >
                          <span className="composer-send-menu-row">
                            <span className="composer-send-menu-label">发送消息</span>
                            <kbd className="composer-send-menu-kbd">
                              {sendOnEnter ? 'Enter' : 'Ctrl+↵'}
                            </kbd>
                          </span>
                        </button>
                        {onCompactAndSend && hasConversation && (
                          <button
                            type="button"
                            role="menuitem"
                            className="composer-send-menu-item"
                            disabled={!canSend}
                            onClick={() => {
                              setOpenPopover(null)
                              void onCompactAndSend()
                            }}
                          >
                            <span className="composer-send-menu-row">
                              <span className="composer-send-menu-label">压缩并发送</span>
                              {compactAndSendHint.recommended && (
                                <span className="composer-send-menu-rec">推荐</span>
                              )}
                            </span>
                            <span className="composer-send-menu-sub ellipsis">
                              {compactAndSendHint.reason === 'high-context'
                                ? `上下文已达 ${contextPct}% · 先 /compact 再自动发送（失败保留草稿）`
                                : compactAndSendHint.reason === 'long-idle'
                                  ? '会话闲置较久 · 先 /compact 再自动发送（失败保留草稿）'
                                  : '先执行 /compact 生成 Checkpoint，成功后自动发送'}
                            </span>
                          </button>
                        )}
                        {onSendAndMoveOn && (
                          <button
                            type="button"
                            role="menuitem"
                            className="composer-send-menu-item"
                            disabled={!canSend}
                            onClick={() => {
                              setOpenPopover(null)
                              void onSendAndMoveOn()
                            }}
                          >
                            <span className="composer-send-menu-row">
                              <span className="composer-send-menu-label">发送并切到下一待处理会话</span>
                              <kbd className="composer-send-menu-kbd">Ctrl+Shift+↵</kbd>
                            </span>
                            <span className="composer-send-menu-sub ellipsis">
                              {nextActionableLabel ?? '当前无其他待审批/待处理会话'}
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={!canSend}
                  title={
                    stagingCount > 0
                      ? '正在暂存图片附件，请稍候完成后发送'
                      : isCompacting
                        ? '正在压缩上下文，完成后方可发送'
                        : editResendState
                          ? sendOnEnter
                            ? '确认编辑并重发（将清除该消息及后续聊天记录）(Enter)'
                            : '确认编辑并重发（将清除该消息及后续聊天记录）(Ctrl+Enter)'
                          : sendOnEnter
                            ? '发送 (Enter)'
                            : '发送 (Ctrl+Enter)'
                  }
                  aria-label={editResendState ? '确认编辑并重发' : '发送消息'}
                  onClick={() => void onSend()}
                >
                  <ArrowUp size={16} strokeWidth={2.4} />
                </button>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>

      {/* Image Attachment Lightbox Preview (mounted outside .composer-shell container-type) */}
      <ModalShell
        open={Boolean(activeLightboxItem)}
        onClose={() => setLightboxAttachmentId(null)}
        ariaLabel={
          activeLightboxItem ? `预览附件图片：${activeLightboxItem.att.fileName}` : '预览附件图片'
        }
        cardClassName="composer-lightbox-card"
      >
        {activeLightboxItem && (
          <>
            <div className="panel-header composer-lightbox-header">
              <div className="composer-lightbox-title-group">
                <strong className="ellipsis">{activeLightboxItem.att.fileName}</strong>
                <span className="badge">{formatHandoffBytes(activeLightboxItem.att.size)}</span>
                {previewableAttachments.length > 1 && (
                  <span className="badge">
                    {lightboxIndex + 1} / {previewableAttachments.length}
                  </span>
                )}
              </div>
              <div className="composer-lightbox-actions">
                {previewableAttachments.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="icon-btn"
                      title="上一张 (←)"
                      aria-label="上一张附件图片"
                      onClick={() => stepLightbox(-1)}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title="下一张 (→)"
                      aria-label="下一张附件图片"
                      onClick={() => stepLightbox(1)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="ghost composer-lightbox-copy-btn"
                  title="复制图片到剪贴板"
                  onClick={() => void handleCopyLightboxImage()}
                >
                  {lightboxCopied ? (
                    <>
                      <Check size={12} style={{ color: 'var(--green)' }} />
                      <span>已复制</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} />
                      <span>复制图片</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="danger composer-lightbox-remove-btn"
                  title="从当前草稿移除此附件"
                  onClick={handleRemoveFromLightbox}
                >
                  <Trash2 size={12} />
                  <span>移除</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭图片预览"
                  onClick={() => setLightboxAttachmentId(null)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="composer-lightbox-body">
              <img
                src={activeLightboxItem.src}
                alt={activeLightboxItem.att.fileName}
                className="composer-lightbox-img"
              />
            </div>
          </>
        )}
      </ModalShell>
    </div>
  )
}
