import { spawn } from 'node:child_process'
import type {
  RateLimitGroupInfo,
  RateLimitInfo,
  RateLimitWindow
} from '@shared/events'
import { terminateProcessTree } from '@core/utils/processTree'
import { resolveTrustedExecutable } from '@core/utils/resolveExecutable'
import type { ProbeCommandRunner } from './ProbeService'

const DEFAULT_CACHE_TTL_MS = 3 * 60_000
const DEFAULT_TIMEOUT_MS = 10_000
const FIVE_HOUR_MINS = 300
const WEEKLY_MINS = 10_080

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function toNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function slugifyGroupId(name: string, fallbackIdx: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || `group-${fallbackIdx + 1}`
}

/**
 * Parses an ISO-8601 timestamp or numeric Unix timestamp into Unix seconds.
 * Explicitly treats epoch zero (`1970-01-01T00:00:00Z` / `0`) and invalid values as `0`.
 */
export function parseAgyResetTime(raw: unknown): number {
  if (raw === null || raw === undefined) return 0
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0
    return raw >= 10_000_000_000 ? Math.floor(raw / 1000) : Math.floor(raw)
  }
  if (typeof raw !== 'string') return 0
  const trimmed = raw.trim()
  if (!trimmed) return 0
  if (/^1970-01-01T00:00:00(?:\.0+)?(?:Z|\+00:00|-00:00)$/i.test(trimmed)) return 0
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.floor(ms / 1000)
}

function detectAgyBucketWindowKind(bucket: Record<string, unknown>): '5h' | 'weekly' | null {
  const winRaw = (toNonEmptyString(bucket.window) ?? '').toLowerCase()
  if (winRaw === '5h' || winRaw === '5hour' || winRaw === 'five_hour' || winRaw === '5-hour') {
    return '5h'
  }
  if (winRaw === 'weekly' || winRaw === 'week' || winRaw === '7d') {
    return 'weekly'
  }
  const hint = `${toNonEmptyString(bucket.id) ?? ''} ${toNonEmptyString(bucket.name) ?? ''}`.toLowerCase()
  if (/(?:^|[^a-z0-9])5h(?:$|[^a-z0-9])|five[\s-]*hour|5[\s-]*hour/.test(hint)) return '5h'
  if (/week|7d/.test(hint)) return 'weekly'
  return null
}

function parseAgyBucketWindow(
  bucket: Record<string, unknown>,
  durationMins: number
): RateLimitWindow | null {
  const rawFraction =
    typeof bucket.remaining_fraction === 'number'
      ? bucket.remaining_fraction
      : typeof bucket.remainingFraction === 'number'
        ? bucket.remainingFraction
        : null
  if (rawFraction === null || !Number.isFinite(rawFraction)) return null
  const clamped = Math.max(0, Math.min(1, rawFraction))
  const usedPercent = Math.round((1 - clamped) * 100)
  const resetsAt = parseAgyResetTime(bucket.reset_time ?? bucket.resetTime)
  return {
    usedPercent,
    windowDurationMins: durationMins,
    resetsAt
  }
}

function extractJsonObject(stdout: string): unknown | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fallback: locate the outer JSON object if CLI printed status lines around it
    const firstBrace = trimmed.indexOf('{')
    const lastBrace = trimmed.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

export function cloneRateLimitInfo(info: RateLimitInfo): RateLimitInfo {
  return {
    ...(info.limitId !== undefined ? { limitId: info.limitId } : {}),
    ...(info.limitName !== undefined ? { limitName: info.limitName } : {}),
    ...(info.planType !== undefined ? { planType: info.planType } : {}),
    ...(info.tier !== undefined ? { tier: info.tier } : {}),
    ...(info.primary ? { primary: { ...info.primary } } : {}),
    ...(info.secondary ? { secondary: { ...info.secondary } } : {}),
    ...(info.groups
      ? {
          groups: info.groups.map((g) => ({
            ...g,
            ...(g.primary ? { primary: { ...g.primary } } : {}),
            ...(g.secondary ? { secondary: { ...g.secondary } } : {}),
            ...(g.credits ? { credits: { ...g.credits } } : {}),
            ...(g.individualLimit ? { individualLimit: { ...g.individualLimit } } : {})
          }))
        }
      : {}),
    ...(info.credits ? { credits: { ...info.credits } } : {}),
    ...(info.individualLimit ? { individualLimit: { ...info.individualLimit } } : {}),
    ...(info.spendControlReached !== undefined
      ? { spendControlReached: info.spendControlReached }
      : {}),
    ...(info.ordinaryUsageAllowed !== undefined
      ? { ordinaryUsageAllowed: info.ordinaryUsageAllowed }
      : {})
  }
}

/**
 * Parses `agy usage --json` stdout into Patchbay's unified `RateLimitInfo`.
 *
 * Maps `command.data.groups[].buckets[]` (`window: '5h' | 'weekly'`, `remaining_fraction`,
 * `reset_time`, `name`, `description`):
 * - `usedPercent = Math.round((1 - clamp(remaining_fraction, 0, 1)) * 100)`
 * - `1970-01-01T00:00:00Z` -> `resetsAt = 0`
 * - Primary group (prefers `Gemini Models`, otherwise first valid group) maps to
 *   `primary` (300 mins / 5h) and `secondary` (10080 mins / weekly) while keeping all groups
 *   in `RateLimitInfo.groups`.
 */
export function parseAgyUsageJson(stdout: string): RateLimitInfo | null {
  const parsed = extractJsonObject(stdout)
  if (!parsed || typeof parsed !== 'object') return null

  const root = asRecord(parsed)
  const command = asRecord(root.command)
  const data = asRecord(command.data ?? root.data)
  const rawGroups = Array.isArray(data.groups) ? data.groups : []
  if (rawGroups.length === 0) return null

  const groups: RateLimitGroupInfo[] = []
  for (let idx = 0; idx < rawGroups.length; idx++) {
    const gRec = asRecord(rawGroups[idx])
    const name = toNonEmptyString(gRec.name) ?? `Group ${idx + 1}`
    const description = toNonEmptyString(gRec.description)
    const rawBuckets = Array.isArray(gRec.buckets) ? gRec.buckets : []

    let primary: RateLimitWindow | undefined
    let secondary: RateLimitWindow | undefined
    let derivedId = toNonEmptyString(gRec.id)

    for (const rawBucket of rawBuckets) {
      const bRec = asRecord(rawBucket)
      const kind = detectAgyBucketWindowKind(bRec)
      if (kind === '5h') {
        const win = parseAgyBucketWindow(bRec, FIVE_HOUR_MINS)
        if (win) primary = win
      } else if (kind === 'weekly') {
        const win = parseAgyBucketWindow(bRec, WEEKLY_MINS)
        if (win) secondary = win
      }
      if (!derivedId) {
        const bId = toNonEmptyString(bRec.id)
        if (bId) {
          const stripped = bId.replace(/[-_](?:5h|weekly|week|5hour)$/i, '').trim()
          if (stripped) derivedId = stripped
        }
      }
    }

    if (!primary && !secondary) continue
    groups.push({
      id: derivedId ?? slugifyGroupId(name, idx),
      name,
      ...(description ? { description } : {}),
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {})
    })
  }

  if (groups.length === 0) return null

  const mainGroup =
    groups.find((g) => g.name.toLowerCase() === 'gemini models') ??
    groups.find((g) => /gemini/i.test(g.name)) ??
    groups[0]!

  return {
    limitId: mainGroup.id,
    limitName: mainGroup.name,
    ...(mainGroup.primary ? { primary: { ...mainGroup.primary } } : {}),
    ...(mainGroup.secondary ? { secondary: { ...mainGroup.secondary } } : {}),
    groups
  }
}

async function defaultAgyQuotaRunner(
  command: string,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let spec: ReturnType<typeof resolveTrustedExecutable>
  try {
    spec = resolveTrustedExecutable(command)
  } catch (err: unknown) {
    return {
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1
    }
  }

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const child = spawn(spec.command, [...spec.argsPrefix, ...args], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const finish = (exitCode: number, fallbackStderr?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8') || fallbackStderr || ''
      resolve({ stdout, stderr, exitCode })
    }

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', (err) => finish(1, err.message))
    child.on('close', (code) => {
      finish(timedOut ? 1 : typeof code === 'number' ? code : 1, timedOut ? 'Timed out' : undefined)
    })

    const timer = setTimeout(() => {
      timedOut = true
      void terminateProcessTree(child.pid, () => child.kill('SIGKILL')).finally(() => {
        finish(1, 'Timed out')
      })
    }, timeoutMs)
  })
}

export interface AgyQuotaServiceOptions {
  runner?: ProbeCommandRunner
  cacheTtlMs?: number
  timeoutMs?: number
  now?: () => number
}

export interface QuotaFetchResult {
  rateLimit: RateLimitInfo
  fetchedAt: number
}

/**
 * Zero-dependency read-only quota probe for Antigravity (`agy usage --json`).
 * Features TTL caching (default 3 min), in-flight deduplication, and silent null fallback on errors.
 */
export class AgyQuotaService {
  private readonly runner: ProbeCommandRunner
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly now: () => number
  private cached: QuotaFetchResult | null = null
  private inFlight: Promise<QuotaFetchResult | null> | null = null
  private inFlightForced = false
  private probeSeq = 0

  constructor(options: AgyQuotaServiceOptions = {}) {
    this.runner = options.runner ?? defaultAgyQuotaRunner
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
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
    const res = await this.runner('agy', ['usage', '--json'], this.timeoutMs)
    if (res.exitCode !== 0 && !res.stdout.trim()) return null
    return parseAgyUsageJson(res.stdout)
  }
}
