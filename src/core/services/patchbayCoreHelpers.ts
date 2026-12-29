import { isEngineId, type EngineId, type ModelOption, type RateLimitInfo } from '@shared/events'
import type {
  ChatToolCallItem,
  EngineQuotaQueryOptions,
  EngineQuotaSnapshot,
  PatchbaySettings,
  RestoreBackupResult,
  RestoreBackupSource,
  Session,
  SessionSubagentsSnapshot,
  SubagentWorkItem
} from '@shared/types'
import type { IAgentAdapter } from '../adapters/types'
import type { PatchbayRepository } from '../db/repositories'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'
import type { AgyQuotaService } from './AgyQuotaService'
import { cloneRateLimitInfo } from './AgyQuotaService'
import type { CodexQuotaService } from './CodexQuotaService'
import type { SessionMessageStore } from './SessionMessageStore'
import type { SubagentInspectorService } from './SubagentInspectorService'
import type { TurnExecutionService } from './TurnExecutionService'

export function mergeModelOptionsWithThoughtLevels(
  existing: readonly ModelOption[] | undefined,
  incoming: readonly ModelOption[]
): ModelOption[] {
  if (!existing || existing.length === 0) {
    return incoming.map((m) => ({
      ...m,
      ...(m.thoughtLevels ? { thoughtLevels: [...m.thoughtLevels] } : {}),
      ...(m.serviceTiers ? { serviceTiers: m.serviceTiers.map((t) => ({ ...t })) } : {})
    }))
  }
  const existingById = new Map(existing.map((m) => [m.id, m]))
  const incomingHasExplicitDefault = incoming.some((m) => m.isDefault === true)
  return incoming.map((m) => {
    const prev = existingById.get(m.id)
    const thoughtLevels =
      m.thoughtLevels && m.thoughtLevels.length > 0
        ? [...m.thoughtLevels]
        : prev?.thoughtLevels && prev.thoughtLevels.length > 0
          ? [...prev.thoughtLevels]
          : undefined
    const defaultThoughtLevel = m.defaultThoughtLevel ?? prev?.defaultThoughtLevel
    const serviceTiers =
      m.serviceTiers && m.serviceTiers.length > 0
        ? m.serviceTiers.map((t) => ({ ...t }))
        : prev?.serviceTiers && prev.serviceTiers.length > 0
          ? prev.serviceTiers.map((t) => ({ ...t }))
          : undefined
    const defaultServiceTier = m.defaultServiceTier ?? prev?.defaultServiceTier
    const isDefault = incomingHasExplicitDefault
      ? m.isDefault === true
      : prev?.isDefault === true
    const { isDefault: _ignoredDefault, ...restIncoming } = m
    return {
      ...restIncoming,
      ...(isDefault ? { isDefault: true } : {}),
      ...(thoughtLevels ? { thoughtLevels } : {}),
      ...(defaultThoughtLevel ? { defaultThoughtLevel } : {}),
      ...(serviceTiers ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {})
    }
  })
}

export async function inspectSessionSubagentsFromCore(deps: {
  sessionId: string
  repo: PatchbayRepository
  messageStore: SessionMessageStore
  turnExecution: TurnExecutionService
  adapters: Record<EngineId, IAgentAdapter>
  subagentInspector: SubagentInspectorService
}): Promise<SessionSubagentsSnapshot> {
  const { sessionId, repo, messageStore, turnExecution, adapters, subagentInspector } = deps
  const session = repo.getSession(sessionId)
  if (!session) {
    return {
      sessionId,
      engine: 'agy',
      subagents: [],
      updatedAt: Date.now()
    }
  }

  const sessionToolCalls: Array<ChatToolCallItem & { createdAt?: number }> = []
  const seenCallIds = new Set<string>()

  try {
    const persisted = messageStore.readMessages(sessionId)
    for (const msg of persisted) {
      if (!msg.toolCalls || msg.toolCalls.length === 0) continue
      for (const tc of msg.toolCalls) {
        if (seenCallIds.has(tc.callId)) continue
        seenCallIds.add(tc.callId)
        sessionToolCalls.push({ ...tc, createdAt: msg.createdAt })
      }
    }
  } catch {
    // Fall back to active turn tool calls if persisted messages are unreadable
  }

  const activeTurn = turnExecution.getActiveTurnSnapshot(sessionId)
  if (activeTurn && activeTurn.toolCalls.length > 0) {
    for (const tc of activeTurn.toolCalls) {
      const existingIdx = sessionToolCalls.findIndex((item) => item.callId === tc.callId)
      if (existingIdx >= 0) {
        sessionToolCalls[existingIdx] = { ...tc, createdAt: activeTurn.startedAt }
      } else {
        seenCallIds.add(tc.callId)
        sessionToolCalls.push({ ...tc, createdAt: activeTurn.startedAt })
      }
    }
  }

  const codexAdapter = adapters.codex as {
    getTrackedSubagents?: (id: string) => SubagentWorkItem[]
  }
  const liveCodexSubagents =
    session.engine === 'codex' ? codexAdapter.getTrackedSubagents?.(sessionId) : undefined

  return subagentInspector.inspectSessionSubagents({
    sessionId,
    engine: session.engine,
    externalSessionId: session.externalSessionId,
    isSessionRunning: Boolean(activeTurn) || session.status === 'running',
    sessionToolCalls,
    liveCodexSubagents
  })
}

export async function fetchEngineQuotasFromCore(deps: {
  options?: EngineQuotaQueryOptions
  agyQuota: AgyQuotaService
  codexQuota: CodexQuotaService
  engineQuotas: Map<EngineId, EngineQuotaSnapshot>
  recordEngineQuota: (
    engine: EngineId,
    rateLimit: RateLimitInfo,
    sourceSessionId: string | null,
    updatedAt?: number,
    mode?: 'merge' | 'replace'
  ) => void
}): Promise<EngineQuotaSnapshot[]> {
  const { options, agyQuota, codexQuota, engineQuotas, recordEngineQuota } = deps
  const forceRefresh = options?.forceRefresh === true
  const requestedEngines =
    Array.isArray(options?.engines) && options.engines.length > 0
      ? new Set<EngineId>(options.engines.filter((e): e is EngineId => isEngineId(e)))
      : null
  const shouldQueryAgy = !requestedEngines || requestedEngines.has('agy')
  const shouldQueryCodex = !requestedEngines || requestedEngines.has('codex')

  const [agyRes, codexRes] = await Promise.allSettled([
    shouldQueryAgy ? agyQuota.fetchQuotaWithMeta({ forceRefresh }) : Promise.resolve(null),
    shouldQueryCodex ? codexQuota.fetchQuotaWithMeta({ forceRefresh }) : Promise.resolve(null)
  ])

  const applyFetched = (
    engine: EngineId,
    settled: PromiseSettledResult<{ rateLimit: RateLimitInfo; fetchedAt: number } | null>
  ): void => {
    if (settled.status !== 'fulfilled' || !settled.value) return
    const fetched = settled.value
    const existing = engineQuotas.get(engine)
    const existingRl = existing?.rateLimit ?? null
    const existingHasWindows = Boolean(existingRl?.primary || existingRl?.secondary)
    const shouldApply =
      forceRefresh ||
      !existingRl ||
      !existingHasWindows ||
      existing?.updatedAt === null ||
      existing?.updatedAt === undefined ||
      fetched.fetchedAt > existing.updatedAt
    if (shouldApply) {
      recordEngineQuota(
        engine,
        fetched.rateLimit,
        existing?.sourceSessionId ?? null,
        fetched.fetchedAt,
        'replace'
      )
    }
  }

  if (shouldQueryAgy) applyFetched('agy', agyRes)
  if (shouldQueryCodex) applyFetched('codex', codexRes)

  const engines: EngineId[] =
    requestedEngines && requestedEngines.size > 0
      ? [...requestedEngines]
      : ['agy', 'codex']
  return engines.map((engine) => {
    const snap = engineQuotas.get(engine)
    if (!snap) {
      return { engine, rateLimit: null, updatedAt: null, sourceSessionId: null }
    }
    return {
      engine: snap.engine,
      updatedAt: snap.updatedAt,
      sourceSessionId: snap.sourceSessionId,
      rateLimit: snap.rateLimit ? cloneRateLimitInfo(snap.rateLimit) : null
    }
  })
}

export async function executeBackupRestoreFromCore(deps: {
  source?: RestoreBackupSource
  hasActiveWork: () => boolean
  waitBackgroundIdle: () => Promise<void>
  hasActiveRunbooks: () => boolean
  listSessions: () => Session[]
  restoreFromArchive: (source: RestoreBackupSource) => Promise<RestoreBackupResult>
  onHotReloaded: (preRestoreSessions: Session[]) => Promise<void>
  getSettings: () => PatchbaySettings
  settingsListeners: ReadonlySet<(settings: PatchbaySettings) => void>
  diagnostics: DiagnosticLogger
}): Promise<RestoreBackupResult> {
  const { source } = deps
  if (!source || (!source.fileName && !source.filePath)) {
    throw new Error('未指定待还原的备份文件。')
  }
  if (deps.hasActiveWork()) {
    throw new Error('当前仍有运行中或待审批的任务，请先停止全部活跃任务后再执行数据还原。')
  }
  await deps.waitBackgroundIdle()
  if (deps.hasActiveWork() || deps.hasActiveRunbooks()) {
    throw new Error('当前仍有运行中或待审批的任务，请先停止全部活跃任务后再执行数据还原。')
  }
  const preRestoreSessions = deps.listSessions()
  const result = await deps.restoreFromArchive(source)
  if (result.hotReloaded) {
    await deps.onHotReloaded(preRestoreSessions)
    const refreshedSettings = deps.getSettings()
    for (const listener of deps.settingsListeners) {
      try {
        listener(refreshedSettings)
      } catch (err) {
        deps.diagnostics.debugThrottled(
          'core.settings-listener.error',
          { phase: 'restore-backup', ...formatDiagnosticError(err) },
          'core.settings-listener.error'
        )
      }
    }
  }
  return result
}
