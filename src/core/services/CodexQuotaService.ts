import os from 'node:os'
import type {
  RateLimitCreditsInfo,
  RateLimitGroupInfo,
  RateLimitInfo,
  RateLimitSpendLimitInfo,
  RateLimitWindow
} from '@shared/events'
import { asRecord, toNonEmptyString, toNum } from '@shared/runtimeGuards'
import type { InitializeParams } from '@core/adapters/codex/generated/InitializeParams'
import type { GetAccountRateLimitsParams } from '@core/adapters/codex/generated/v2/GetAccountRateLimitsParams'
import {
  JsonRpcStdioClient,
  type JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import { cloneRateLimitInfo, type QuotaFetchResult } from './AgyQuotaService'

const DEFAULT_CACHE_TTL_MS = 3 * 60_000
const DEFAULT_TIMEOUT_MS = 15_000

function parseWindow(raw: unknown): RateLimitWindow | undefined {
  const rec = asRecord(raw)
  if (typeof rec.usedPercent !== 'number' || !Number.isFinite(rec.usedPercent)) return undefined
  return {
    usedPercent: rec.usedPercent,
    windowDurationMins: toNum(rec.windowDurationMins),
    resetsAt: toNum(rec.resetsAt)
  }
}

function parseCredits(raw: unknown): RateLimitCreditsInfo | undefined {
  const rec = asRecord(raw)
  if (typeof rec.hasCredits !== 'boolean' && typeof rec.unlimited !== 'boolean') {
    return undefined
  }
  return {
    hasCredits: Boolean(rec.hasCredits),
    unlimited: Boolean(rec.unlimited),
    balance: typeof rec.balance === 'string' ? rec.balance : null
  }
}

function parseIndividualLimit(raw: unknown): RateLimitSpendLimitInfo | undefined {
  const rec = asRecord(raw)
  if (typeof rec.remainingPercent !== 'number' || !Number.isFinite(rec.remainingPercent)) {
    return undefined
  }
  return {
    limit: typeof rec.limit === 'string' ? rec.limit : String(rec.limit ?? ''),
    used: typeof rec.used === 'string' ? rec.used : String(rec.used ?? ''),
    remainingPercent: rec.remainingPercent,
    resetsAt: toNum(rec.resetsAt)
  }
}

interface ParsedCodexSnapshot {
  limitId?: string
  limitName?: string
  normalModelSlug?: string
  planType?: string
  primary?: RateLimitWindow
  secondary?: RateLimitWindow
  credits?: RateLimitCreditsInfo
  individualLimit?: RateLimitSpendLimitInfo
  spendControlReached?: boolean
}

function parseCodexSnapshot(raw: unknown, fallbackLimitId?: string): ParsedCodexSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = asRecord(raw)
  const limitId = toNonEmptyString(rec.limitId) ?? toNonEmptyString(fallbackLimitId)
  const limitName = toNonEmptyString(rec.limitName)
  const normalModelSlug = toNonEmptyString(rec.normalModelSlug)
  const planType = toNonEmptyString(rec.planType)
  const primary = parseWindow(rec.primary)
  const secondary = parseWindow(rec.secondary)
  const credits = parseCredits(rec.credits)
  const individualLimit = parseIndividualLimit(rec.individualLimit)
  const spendControlReached =
    typeof rec.spendControlReached === 'boolean' ? rec.spendControlReached : undefined

  const hasContent =
    Boolean(limitId || limitName || planType || primary || secondary || credits || individualLimit) ||
    spendControlReached !== undefined
  if (!hasContent) return null

  return {
    limitId,
    limitName,
    normalModelSlug,
    planType,
    primary,
    secondary,
    credits,
    individualLimit,
    spendControlReached
  }
}

/**
 * Unified parser for both Codex `account/rateLimits/read` (`GetAccountRateLimitsResponse`)
 * and `account/rateLimits/updated` (`AccountRateLimitsUpdatedNotification`).
 *
 * Strictly follows the generated schema hierarchy:
 * - Top-level: `ordinaryUsageAllowed`, `rateLimits`, `rateLimitsByLimitId`
 * - Inner `RateLimitSnapshot`: `limitId`, `limitName`, `normalModelSlug`, `primary`, `secondary`,
 *   `credits`, `individualLimit`, `spendControlReached`, `planType`.
 */
export function parseCodexRateLimitsPayload(raw: unknown): RateLimitInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const top = asRecord(raw)

  const ordinaryUsageAllowed =
    typeof top.ordinaryUsageAllowed === 'boolean' ? top.ordinaryUsageAllowed : undefined

  // Support wrapped payload (`{ rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed }`)
  // and defensively tolerate a direct `RateLimitSnapshot` object if ever passed.
  const mainSnap =
    top.rateLimits !== undefined
      ? parseCodexSnapshot(top.rateLimits)
      : parseCodexSnapshot(top)

  const groups: RateLimitGroupInfo[] = []
  let firstGroupPlanType: string | undefined
  let fallbackPrimarySnap: ParsedCodexSnapshot | null = null

  if (
    top.rateLimitsByLimitId &&
    typeof top.rateLimitsByLimitId === 'object' &&
    !Array.isArray(top.rateLimitsByLimitId)
  ) {
    const bucketMap = top.rateLimitsByLimitId as Record<string, unknown>
    for (const [bucketKey, bucketVal] of Object.entries(bucketMap)) {
      const parsed = parseCodexSnapshot(bucketVal, bucketKey)
      if (!parsed) continue
      if (!firstGroupPlanType && parsed.planType) {
        firstGroupPlanType = parsed.planType
      }
      if (!fallbackPrimarySnap || bucketKey.toLowerCase() === 'codex') {
        fallbackPrimarySnap = parsed
      }
      const id = parsed.limitId ?? bucketKey
      const name = parsed.limitName ?? parsed.normalModelSlug ?? id
      const description =
        parsed.normalModelSlug && parsed.normalModelSlug !== name
          ? parsed.normalModelSlug
          : undefined
      groups.push({
        id,
        name,
        ...(description ? { description } : {}),
        ...(parsed.primary ? { primary: parsed.primary } : {}),
        ...(parsed.secondary ? { secondary: parsed.secondary } : {}),
        ...(parsed.credits ? { credits: parsed.credits } : {}),
        ...(parsed.individualLimit ? { individualLimit: parsed.individualLimit } : {}),
        ...(parsed.spendControlReached !== undefined
          ? { spendControlReached: parsed.spendControlReached }
          : {})
      })
    }
  }

  const effective = mainSnap ?? fallbackPrimarySnap
  if (!effective && groups.length === 0 && ordinaryUsageAllowed === undefined) {
    return null
  }

  const resolvedSpendControl =
    effective?.spendControlReached !== undefined
      ? effective.spendControlReached
      : groups.some((g) => g.spendControlReached === true)
        ? true
        : groups.some((g) => g.spendControlReached === false)
          ? false
          : undefined

  return {
    ...(effective?.limitId ? { limitId: effective.limitId } : {}),
    ...(effective?.limitName ? { limitName: effective.limitName } : {}),
    ...(effective?.planType ?? firstGroupPlanType
      ? { planType: effective?.planType ?? firstGroupPlanType }
      : {}),
    ...(effective?.primary ? { primary: effective.primary } : {}),
    ...(effective?.secondary ? { secondary: effective.secondary } : {}),
    ...(groups.length > 0 ? { groups } : {}),
    ...(effective?.credits ? { credits: effective.credits } : {}),
    ...(effective?.individualLimit ? { individualLimit: effective.individualLimit } : {}),
    ...(resolvedSpendControl !== undefined ? { spendControlReached: resolvedSpendControl } : {}),
    ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {})
  }
}

export interface CodexQuotaServiceOptions {
  clientOptions?: JsonRpcStdioClientOptions
  cacheTtlMs?: number
  timeoutMs?: number
  now?: () => number
}

/**
 * Zero-dependency session-free Codex quota reader via `codex app-server` `account/rateLimits/read`.
 * Pins `capabilities.experimentalApi = false` (Invariant #4), caches with 3-min TTL, deduplicates
 * concurrent requests, cleanly tears down the short-lived child process, and degrades silently to null.
 */
export class CodexQuotaService {
  private readonly clientOptions?: JsonRpcStdioClientOptions
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly now: () => number
  private cached: QuotaFetchResult | null = null
  private inFlight: Promise<QuotaFetchResult | null> | null = null
  private inFlightForced = false
  private probeSeq = 0
  private readonly activeClients = new Set<JsonRpcStdioClient>()
  private disposed = false

  constructor(options: CodexQuotaServiceOptions = {}) {
    this.clientOptions = options.clientOptions
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const clients = [...this.activeClients]
    this.activeClients.clear()
    await Promise.allSettled(clients.map((client) => client.kill().catch(() => {})))
  }

  disposeSync(): void {
    this.disposed = true
    const clients = [...this.activeClients]
    this.activeClients.clear()
    for (const client of clients) {
      try {
        client.killSync()
      } catch {
        // ignore emergency teardown errors
      }
    }
  }

  clearCache(): void {
    this.cached = null
    this.probeSeq += 1
  }

  getCached(): RateLimitInfo | null {
    const hit = this.getCachedWithMeta()
    return hit ? cloneRateLimitInfo(hit.rateLimit) : null
  }

  getCachedWithMeta(): QuotaFetchResult | null {
    if (!this.cached) return null
    if (this.now() - this.cached.fetchedAt > this.cacheTtlMs) return null
    return {
      rateLimit: cloneRateLimitInfo(this.cached.rateLimit),
      fetchedAt: this.cached.fetchedAt
    }
  }

  async fetchQuota(options?: { forceRefresh?: boolean }): Promise<RateLimitInfo | null> {
    const res = await this.fetchQuotaWithMeta(options)
    return res ? cloneRateLimitInfo(res.rateLimit) : null
  }

  async fetchQuotaWithMeta(options?: {
    forceRefresh?: boolean
  }): Promise<QuotaFetchResult | null> {
    const forceRefresh = options?.forceRefresh === true
    if (!forceRefresh) {
      const hit = this.getCachedWithMeta()
      if (hit) return hit
    }

    if (this.inFlight && (!forceRefresh || this.inFlightForced)) {
      const result = await this.inFlight
      return result
        ? { rateLimit: cloneRateLimitInfo(result.rateLimit), fetchedAt: result.fetchedAt }
        : null
    }

    const seq = ++this.probeSeq
    const promise = this.probeOnce()
      .then((parsed) => {
        if (!parsed) return null
        const entry: QuotaFetchResult = {
          rateLimit: cloneRateLimitInfo(parsed),
          fetchedAt: this.now()
        }
        if (seq === this.probeSeq) {
          this.cached = entry
        }
        return entry
      })
      .catch(() => null)
      .finally(() => {
        if (this.inFlight === promise) {
          this.inFlight = null
          this.inFlightForced = false
        }
      })

    this.inFlight = promise
    this.inFlightForced = forceRefresh
    const result = await promise
    return result
      ? { rateLimit: cloneRateLimitInfo(result.rateLimit), fetchedAt: result.fetchedAt }
      : null
  }

  private async probeOnce(): Promise<RateLimitInfo | null> {
    if (this.disposed) return null
    const client = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      {
        onNotification: () => {},
        onServerRequest: (rpcId) => {
          client.respondError(rpcId, -32601, 'Not supported during quota lookup')
        }
      },
      undefined,
      this.clientOptions
    )

    this.activeClients.add(client)
    try {
      await client.startAsync()
      if (this.disposed) return null
      // Invariant #4: Always pin capabilities.experimentalApi = false
      const initParams: InitializeParams = {
        clientInfo: {
          name: 'patchbay',
          title: 'Patchbay',
          version: '0.1.0'
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false
        }
      }
      await client.request('initialize', initParams, this.timeoutMs)
      client.notify('initialized', {})
      const params: GetAccountRateLimitsParams = {
        excludeResetCreditDetails: true
      }
      const res = await client.request('account/rateLimits/read', params, this.timeoutMs)
      return parseCodexRateLimitsPayload(res)
    } finally {
      this.activeClients.delete(client)
      await client.kill().catch(() => {})
    }
  }
}
