import { isEngineId, type EngineId, type ModelOption } from '@shared/events'
import type {
  EngineLogoutResult,
  EngineQuotaQueryOptions,
  EngineQuotaSnapshot,
  ReloadEngineRuntimeInput,
  ReloadEngineRuntimeItem,
  ReloadEngineRuntimeResult,
  Session
} from '@shared/types'
import type { IAgentAdapter } from '../adapters/types'
import type { EngineAuthService } from './EngineAuthService'

export interface EngineRuntimeReloadDeps {
  adapters: Record<EngineId, IAgentAdapter>
  engineAuth: EngineAuthService
  listSessions: () => Session[]
  isSessionBusy: (sessionId: string) => boolean
  hasPendingApprovals: (sessionId: string) => boolean
  clearSessionRuntimeCaches: (sessionId: string) => void
  invalidateEngineCaches: (engine: EngineId) => void
  getEngineQuotas: (options?: EngineQuotaQueryOptions) => Promise<EngineQuotaSnapshot[]>
  listEngineModels: (engine: EngineId, options?: { refresh?: boolean }) => Promise<ModelOption[]>
  now: () => number
}

/**
 * Coordinates safe engine logout & hot-reload without interrupting active turns,
 * compactions, resumes, aborts, or pending approvals.
 */
export class EngineRuntimeReloadService {
  constructor(private readonly deps: EngineRuntimeReloadDeps) {}

  async logoutEngine(engine: EngineId): Promise<EngineLogoutResult> {
    const result = await this.deps.engineAuth.logout(engine)
    if (result.ok) {
      await this.closeIdleSessionsForEngine(engine)
      this.deps.invalidateEngineCaches(engine)
    }
    return result
  }

  async closeIdleSessionsForEngine(engine: EngineId): Promise<{
    closedIdleSessionCount: number
    skippedActiveSessionIds: string[]
  }> {
    const adapter = this.deps.adapters[engine] as IAgentAdapter & {
      getTrackedSessionIds?: () => string[]
    }
    const trackedIds = new Set<string>(
      typeof adapter.getTrackedSessionIds === 'function' ? adapter.getTrackedSessionIds() : []
    )
    const engineSessions = this.deps.listSessions().filter((s) => s.engine === engine)
    const activeIds = new Set<string>()
    for (const session of engineSessions) {
      const isBusy =
        session.status === 'running' ||
        this.deps.isSessionBusy(session.id) ||
        this.deps.hasPendingApprovals(session.id)
      if (isBusy) {
        activeIds.add(session.id)
      }
    }
    for (const sid of trackedIds) {
      if (this.deps.isSessionBusy(sid) || this.deps.hasPendingApprovals(sid)) {
        activeIds.add(sid)
      }
    }

    const idleTrackedIds = [...trackedIds].filter((sid) => !activeIds.has(sid))
    let closedIdleSessionCount = 0
    if (idleTrackedIds.length > 0) {
      const results = await Promise.allSettled(
        idleTrackedIds.map(async (sid) => {
          // Re-check right before closing to avoid TOCTOU races with concurrent sendPrompt/compact
          if (this.deps.isSessionBusy(sid) || this.deps.hasPendingApprovals(sid)) {
            activeIds.add(sid)
            return false
          }
          await adapter.closeSession(sid)
          this.deps.clearSessionRuntimeCaches(sid)
          return true
        })
      )
      closedIdleSessionCount = results.filter(
        (r) => r.status === 'fulfilled' && r.value === true
      ).length
    }

    // Clear stale per-session rate-limit / model snapshots for non-running sessions of this engine
    for (const session of engineSessions) {
      if (!activeIds.has(session.id)) {
        this.deps.clearSessionRuntimeCaches(session.id)
      }
    }

    return {
      closedIdleSessionCount,
      skippedActiveSessionIds: [...activeIds]
    }
  }

  async reloadEngineRuntime(
    input?: ReloadEngineRuntimeInput
  ): Promise<ReloadEngineRuntimeResult> {
    const requested =
      Array.isArray(input?.engines) && input.engines.length > 0
        ? [...new Set(input.engines.filter((e): e is EngineId => isEngineId(e)))]
        : (['agy', 'codex', 'workbuddy'] as EngineId[])
    const engines: EngineId[] =
      requested.length > 0 ? requested : ['agy', 'codex', 'workbuddy']
    const shouldRefreshAuth = input?.refreshAuth !== false
    const shouldRefreshQuotas = input?.refreshQuotas !== false
    const shouldRefreshModels = input?.refreshModels === true

    const items: ReloadEngineRuntimeItem[] = await Promise.all(
      engines.map(async (engine) => {
        const { closedIdleSessionCount, skippedActiveSessionIds } =
          await this.closeIdleSessionsForEngine(engine)
        this.deps.invalidateEngineCaches(engine)

        const [authRes, quotaRes, modelRes] = await Promise.allSettled([
          shouldRefreshAuth
            ? this.deps.engineAuth.getStatus({ engines: [engine], forceRefresh: true })
            : Promise.resolve(null),
          shouldRefreshQuotas && (engine === 'agy' || engine === 'codex')
            ? this.deps.getEngineQuotas({ engines: [engine], forceRefresh: true })
            : Promise.resolve(null),
          shouldRefreshModels
            ? this.deps.listEngineModels(engine, { refresh: true })
            : Promise.resolve(null)
        ])

        const authStatus =
          authRes.status === 'fulfilled' && Array.isArray(authRes.value)
            ? (authRes.value[0] ?? null)
            : null
        const quotaRefreshed =
          quotaRes.status === 'fulfilled' &&
          Array.isArray(quotaRes.value) &&
          Boolean(quotaRes.value.find((q) => q.engine === engine)?.rateLimit)
        const modelsRefreshed =
          modelRes.status === 'fulfilled' &&
          Array.isArray(modelRes.value) &&
          modelRes.value.length > 0

        return {
          engine,
          closedIdleSessionCount,
          skippedActiveSessionIds,
          quotaRefreshed,
          modelsRefreshed,
          authStatus
        }
      })
    )

    const totalClosed = items.reduce((sum, item) => sum + item.closedIdleSessionCount, 0)
    const totalSkipped = items.reduce((sum, item) => sum + item.skippedActiveSessionIds.length, 0)
    const authRefreshedCount = items.filter(
      (item) => item.authStatus !== null && item.authStatus !== undefined
    ).length
    const quotaExpectedCount = shouldRefreshQuotas
      ? items.filter((item) => item.engine === 'agy' || item.engine === 'codex').length
      : 0
    const quotaRefreshedCount = items.filter((item) => item.quotaRefreshed).length

    const engineLabels = items.map((i) => i.engine.toUpperCase()).join(' / ')
    const parts: string[] = [`已重载 ${engineLabels}`]
    parts.push(
      totalClosed > 0
        ? `释放 ${totalClosed} 个空闲引擎进程`
        : '当前无驻留空闲进程，已清空引擎缓存'
    )
    const refreshNotes: string[] = []
    if (shouldRefreshAuth && authRefreshedCount > 0) {
      refreshNotes.push('登录态')
    }
    if (quotaExpectedCount > 0 && quotaRefreshedCount > 0) {
      refreshNotes.push('配额')
    }
    if (shouldRefreshModels && items.some((i) => i.modelsRefreshed)) {
      refreshNotes.push('模型列表')
    }
    if (refreshNotes.length > 0) {
      parts.push(`已刷新${refreshNotes.join('与')}`)
    }
    if (quotaExpectedCount > 0 && quotaRefreshedCount === 0) {
      parts.push('配额暂未获取到最新数据')
    }
    if (totalSkipped > 0) {
      parts.push(`${totalSkipped} 个运行中会话已保留未打断`)
    }

    return {
      reloadedAt: this.deps.now(),
      items,
      summary: `${parts.join('，')}。`
    }
  }
}
