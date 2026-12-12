import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import type { EngineId } from '@shared/events'
import type {
  LocalGlobalUsageQuery,
  LocalGlobalUsageResult,
  LocalGlobalUsageSourceSummary,
  LocalUsageSourceId,
  UsageEngineModelBreakdown,
  UsageTimeGranularity,
  UsageTotals,
  UsageTrendBucket
} from '@shared/types'
import { computeCacheHitRate, resolveTrendBucket } from './UsageAnalyticsService'

interface ScannedUsageEvent {
  ts: number
  model: string
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  dedupKey: string
}

interface CachedFileEntry {
  mtimeMs: number
  size: number
  events: ScannedUsageEvent[]
}

export interface LocalUsageScannerOptions {
  roots?: Partial<Record<LocalUsageSourceId, string>>
  now?: () => number
}

const ALL_SOURCES: readonly LocalUsageSourceId[] = ['agy-cli', 'agy-desktop', 'codex-cli']
const MAX_CACHE_ENTRIES = 5_000
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024
const SCAN_BATCH_SIZE = 24
const MAX_CODEX_WALK_DEPTH = 4

const SOURCE_META: Record<LocalUsageSourceId, { label: string; engine: EngineId }> = {
  'agy-cli': { label: 'Antigravity CLI', engine: 'agy' },
  'agy-desktop': { label: 'Antigravity Desktop', engine: 'agy' },
  'codex-cli': { label: 'Codex CLI', engine: 'codex' }
}

function toSafeNonNegInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.floor(Math.min(raw, Number.MAX_SAFE_INTEGER))
}

function emptyTotals(): UsageTotals {
  return {
    turnCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    avgDurationMs: null
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(targetRealPath: string, rootRealPath: string): boolean {
  const normTarget = normalizePathForCompare(targetRealPath)
  const normRoot = normalizePathForCompare(rootRealPath)
  if (normTarget === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep
  return normTarget.startsWith(prefix)
}

function defaultRoots(): Record<LocalUsageSourceId, string> {
  const home = os.homedir()
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, '.codex')
  return {
    'agy-cli': path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    'agy-desktop': path.join(home, '.gemini', 'antigravity', 'brain'),
    'codex-cli': path.join(codexHome, 'sessions')
  }
}

async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

async function parseAgyTranscriptFile(
  filePath: string,
  sourceId: LocalUsageSourceId,
  fallbackTs: number
): Promise<ScannedUsageEvent[]> {
  const events: ScannedUsageEvent[] = []
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let lineIdx = 0

  try {
    for await (const rawLine of rl) {
      lineIdx += 1
      const line = rawLine.trim()
      if (!line || (!line.includes('input_tokens') && !line.includes('output_tokens') && !line.includes('cache_read_tokens'))) {
        continue
      }
      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        obj = parsed as Record<string, unknown>
      } catch {
        continue
      }

      const uncachedInput = toSafeNonNegInt(obj.input_tokens)
      const cachedRead = toSafeNonNegInt(obj.cache_read_tokens)
      const cachedWrite = toSafeNonNegInt(obj.cache_write_tokens)
      const rawOutput = toSafeNonNegInt(obj.output_tokens)
      const reasoning = toSafeNonNegInt(obj.thinking_tokens ?? obj.thought_tokens)

      const inputTokens = uncachedInput + cachedRead + cachedWrite
      const outputTokens = Math.max(rawOutput, reasoning)
      const totalTokens = inputTokens + outputTokens
      if (totalTokens <= 0) continue

      const createdAtRaw = obj.created_at
      const parsedTs =
        typeof createdAtRaw === 'string'
          ? Date.parse(createdAtRaw)
          : typeof createdAtRaw === 'number' && Number.isFinite(createdAtRaw)
            ? createdAtRaw
            : NaN
      const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? Math.floor(parsedTs) : fallbackTs

      const model =
        typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'default'
      const stepIndex =
        typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
          ? obj.step_index
          : lineIdx
      // Fingerprint excludes filePath so inherited fork history across sibling sessions deduplicates cleanly
      const dedupKey = `${sourceId}|${ts}|${model}|${stepIndex}|${inputTokens}|${cachedRead}|${cachedWrite}|${outputTokens}`

      events.push({
        ts,
        model,
        inputTokens,
        outputTokens,
        cachedReadTokens: cachedRead,
        cachedWriteTokens: cachedWrite,
        reasoningTokens: reasoning,
        totalTokens,
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return events
}

interface CodexVec {
  input: number
  cachedRead: number
  cachedWrite: number
  output: number
  reasoning: number
  total: number
}

function readCodexVec(raw: unknown): CodexVec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  return {
    input: toSafeNonNegInt(r.input_tokens),
    cachedRead: toSafeNonNegInt(r.cached_input_tokens),
    cachedWrite: toSafeNonNegInt(r.cache_write_input_tokens),
    output: toSafeNonNegInt(r.output_tokens),
    reasoning: toSafeNonNegInt(r.reasoning_output_tokens),
    total: toSafeNonNegInt(r.total_tokens)
  }
}

function isCodexSyntheticOverwrite(v: CodexVec): boolean {
  return (
    v.total > 0 &&
    v.input === 0 &&
    v.cachedRead === 0 &&
    v.cachedWrite === 0 &&
    v.output === 0 &&
    v.reasoning === 0
  )
}

function codexVecEqual(a: CodexVec, b: CodexVec): boolean {
  return (
    a.input === b.input &&
    a.cachedRead === b.cachedRead &&
    a.cachedWrite === b.cachedWrite &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    a.total === b.total
  )
}

function codexVecMonotonic(next: CodexVec, prev: CodexVec): boolean {
  return (
    next.input >= prev.input &&
    next.cachedRead >= prev.cachedRead &&
    next.cachedWrite >= prev.cachedWrite &&
    next.output >= prev.output &&
    next.reasoning >= prev.reasoning &&
    next.total >= prev.total
  )
}

async function parseCodexRolloutFile(
  filePath: string,
  fallbackTs: number
): Promise<ScannedUsageEvent[]> {
  const events: ScannedUsageEvent[] = []
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let currentModel = 'default'
  let prevTotal: CodexVec | null = null

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (
        !line ||
        (!line.includes('token_count') && !line.includes('turn_context') && !line.includes('session_meta'))
      ) {
        continue
      }
      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        obj = parsed as Record<string, unknown>
      } catch {
        continue
      }

      const type = obj.type
      const payload =
        obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
          ? (obj.payload as Record<string, unknown>)
          : null
      if (!payload) continue

      if (type === 'turn_context' || type === 'session_meta') {
        const m = payload.model
        if (typeof m === 'string' && m.trim()) {
          currentModel = m.trim()
        }
        continue
      }

      if (type !== 'event_msg' || payload.type !== 'token_count') continue
      const info =
        payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null
      if (!info) continue

      const totalVec = readCodexVec(info.total_token_usage)
      const lastVec = readCodexVec(info.last_token_usage)
      if (!totalVec || isCodexSyntheticOverwrite(totalVec)) {
        prevTotal = null
        continue
      }

      let delta: CodexVec | null = null
      if (!prevTotal) {
        // First token_count in rollout file: if last === total or total > 0 from start of file,
        // accept totalVec as the initial confirmed delta and set baseline.
        delta = totalVec
      } else if (codexVecEqual(totalVec, prevTotal)) {
        continue
      } else if (codexVecMonotonic(totalVec, prevTotal)) {
        delta = {
          input: totalVec.input - prevTotal.input,
          cachedRead: totalVec.cachedRead - prevTotal.cachedRead,
          cachedWrite: totalVec.cachedWrite - prevTotal.cachedWrite,
          output: totalVec.output - prevTotal.output,
          reasoning: totalVec.reasoning - prevTotal.reasoning,
          total: Math.max(
            totalVec.total - prevTotal.total,
            totalVec.input - prevTotal.input + (totalVec.output - prevTotal.output)
          )
        }
      } else {
        // Counter reset inside rollout: start fresh epoch; bill lastVec only if it equals totalVec
        delta = lastVec && codexVecEqual(lastVec, totalVec) ? lastVec : null
      }
      prevTotal = totalVec

      if (!delta) continue
      const totalTokens =
        delta.total > 0 ? Math.max(delta.total, delta.input + delta.output) : delta.input + delta.output
      if (totalTokens <= 0 || (delta.input === 0 && delta.output === 0 && delta.cachedRead === 0)) {
        continue
      }

      const tsRaw = obj.timestamp
      const parsedTs =
        typeof tsRaw === 'string'
          ? Date.parse(tsRaw)
          : typeof tsRaw === 'number' && Number.isFinite(tsRaw)
            ? tsRaw
            : NaN
      const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? Math.floor(parsedTs) : fallbackTs

      const dedupKey = `codex-cli|${ts}|${currentModel}|${delta.input}|${delta.cachedRead}|${delta.output}|${totalVec.total}`
      events.push({
        ts,
        model: currentModel,
        inputTokens: delta.input,
        outputTokens: delta.output,
        cachedReadTokens: delta.cachedRead,
        cachedWriteTokens: delta.cachedWrite,
        reasoningTokens: delta.reasoning,
        totalTokens,
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return events
}

async function collectAgyTranscriptFiles(rootRealPath: string): Promise<string[]> {
  const results: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(rootRealPath, { withFileTypes: true })
  } catch {
    return results
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(rootRealPath, entry.name, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      const real = await fs.promises.realpath(candidate)
      if (!isInsideRoot(real, rootRealPath)) continue
      results.push(real)
    } catch {
      // Missing transcript or broken link
    }
  }
  return results
}

async function collectCodexRolloutFiles(
  dirPath: string,
  rootRealPath: string,
  depth = 0
): Promise<string[]> {
  if (depth > MAX_CODEX_WALK_DEPTH) return []
  const results: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
  } catch {
    return results
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const nested = await collectCodexRolloutFiles(fullPath, rootRealPath, depth + 1)
      for (const f of nested) results.push(f)
    } else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
      try {
        const real = await fs.promises.realpath(fullPath)
        if (!isInsideRoot(real, rootRealPath)) continue
        results.push(real)
      } catch {
        // Ignore broken links
      }
    }
  }
  return results
}

/**
 * Pure Node.js, strictly read-only scanner for local CLI & Desktop agent logs
 * (`agy-cli`, `agy-desktop`, `codex-cli`).
 *
 * Architectural & security invariants:
 * - Zero Electron imports; zero writes to SQLite `usage_records`.
 * - Strictly confined to allowlisted log root directories via `realpath` containment checks.
 * - Never reads auth/cookie/credential directories and never stores or emits prompt/reply text.
 * - Maintains an in-memory bounded incremental cache keyed by `(source, path, mtimeMs, size)`.
 */
export class LocalUsageScannerService {
  private readonly roots: Record<LocalUsageSourceId, string>
  private readonly now: () => number
  private readonly fileCache = new Map<string, CachedFileEntry>()

  constructor(options: LocalUsageScannerOptions = {}) {
    const defaults = defaultRoots()
    this.roots = {
      'agy-cli': options.roots?.['agy-cli'] ?? defaults['agy-cli'],
      'agy-desktop': options.roots?.['agy-desktop'] ?? defaults['agy-desktop'],
      'codex-cli': options.roots?.['codex-cli'] ?? defaults['codex-cli']
    }
    this.now = options.now ?? (() => Date.now())
  }

  clearCache(): void {
    this.fileCache.clear()
  }

  async scan(query: LocalGlobalUsageQuery = {}): Promise<LocalGlobalUsageResult> {
    const startedAt = this.now()
    if (query.forceRescan) {
      this.fileCache.clear()
    }

    const selectedSources: LocalUsageSourceId[] =
      Array.isArray(query.sources) && query.sources.length > 0
        ? query.sources.filter((s): s is LocalUsageSourceId => ALL_SOURCES.includes(s))
        : [...ALL_SOURCES]
    const activeSources = selectedSources.length > 0 ? selectedSources : [...ALL_SOURCES]

    const fromTs =
      typeof query.fromTs === 'number' && Number.isFinite(query.fromTs)
        ? Math.floor(query.fromTs)
        : null
    const toTs =
      typeof query.toTs === 'number' && Number.isFinite(query.toTs)
        ? Math.floor(query.toTs)
        : null
    const granularity: UsageTimeGranularity = query.granularity === 'week' ? 'week' : 'day'
    const tzOffsetMinutes =
      typeof query.tzOffsetMinutes === 'number' &&
      Number.isFinite(query.tzOffsetMinutes) &&
      Math.abs(query.tzOffsetMinutes) <= 840
        ? Math.round(query.tzOffsetMinutes)
        : null

    const grandTotals = emptyTotals()
    let totalDedup = 0
    const sourceSummaries: LocalGlobalUsageSourceSummary[] = []
    const modelMap = new Map<string, UsageEngineModelBreakdown>()
    const trendMap = new Map<
      string,
      {
        bucketKey: string
        bucketStartTs: number
        totals: UsageTotals
      }
    >()

    for (const sourceId of activeSources) {
      const meta = SOURCE_META[sourceId]
      const configuredRoot = this.roots[sourceId]
      const srcTotals = emptyTotals()
      let available = false
      let rootRealPath = configuredRoot
      let skippedFiles = 0
      let sessionCount = 0
      let eventCount = 0
      let srcDedup = 0

      try {
        rootRealPath = await fs.promises.realpath(configuredRoot)
        const stat = await fs.promises.stat(rootRealPath)
        available = stat.isDirectory()
      } catch {
        available = false
      }

      if (available) {
        const files =
          sourceId === 'codex-cli'
            ? await collectCodexRolloutFiles(rootRealPath, rootRealPath)
            : await collectAgyTranscriptFiles(rootRealPath)

        const seenDedupKeys = new Set<string>()
        for (let i = 0; i < files.length; i += SCAN_BATCH_SIZE) {
          const batch = files.slice(i, i + SCAN_BATCH_SIZE)
          for (const filePath of batch) {
            let st: fs.Stats
            try {
              st = await fs.promises.stat(filePath)
            } catch {
              skippedFiles += 1
              continue
            }
            if (!st.isFile() || st.size > MAX_SINGLE_FILE_BYTES) {
              skippedFiles += 1
              continue
            }

            const cacheKey = `${sourceId}|${filePath}`
            const cached = this.fileCache.get(cacheKey)
            let fileEvents: ScannedUsageEvent[]
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              fileEvents = cached.events
            } else {
              try {
                fileEvents =
                  sourceId === 'codex-cli'
                    ? await parseCodexRolloutFile(filePath, Math.floor(st.mtimeMs))
                    : await parseAgyTranscriptFile(filePath, sourceId, Math.floor(st.mtimeMs))
              } catch {
                skippedFiles += 1
                continue
              }
              this.putCache(cacheKey, {
                mtimeMs: st.mtimeMs,
                size: st.size,
                events: fileEvents
              })
            }

            let matchedInSession = false
            for (const ev of fileEvents) {
              if (fromTs !== null && ev.ts < fromTs) continue
              if (toTs !== null && ev.ts > toTs) continue

              if (seenDedupKeys.has(ev.dedupKey)) {
                srcDedup += 1
                totalDedup += 1
                continue
              }
              seenDedupKeys.add(ev.dedupKey)
              matchedInSession = true
              eventCount += 1

              accumulateTotals(srcTotals, ev)
              accumulateTotals(grandTotals, ev)

              const modelKey = `${meta.engine}::${ev.model}`
              let mAcc = modelMap.get(modelKey)
              if (!mAcc) {
                mAcc = {
                  engine: meta.engine,
                  model: ev.model,
                  ...emptyTotals()
                }
                modelMap.set(modelKey, mAcc)
              }
              accumulateTotals(mAcc, ev)

              const { bucketKey, bucketStartTs } = resolveTrendBucket(
                ev.ts,
                granularity,
                tzOffsetMinutes
              )
              let tAcc = trendMap.get(bucketKey)
              if (!tAcc) {
                tAcc = { bucketKey, bucketStartTs, totals: emptyTotals() }
                trendMap.set(bucketKey, tAcc)
              }
              accumulateTotals(tAcc.totals, ev)
            }
            if (matchedInSession) {
              sessionCount += 1
            }
          }
          if (i + SCAN_BATCH_SIZE < files.length) {
            await yieldEventLoop()
          }
        }
      }

      finalizeTotals(srcTotals)
      sourceSummaries.push({
        sourceId,
        label: meta.label,
        engine: meta.engine,
        available,
        rootPath: configuredRoot,
        sessionCount,
        eventCount,
        deduplicatedCount: srcDedup,
        skippedFiles,
        totals: srcTotals
      })
    }

    finalizeTotals(grandTotals)
    const byModel = [...modelMap.values()]
      .map((item) => {
        finalizeTotals(item)
        return item
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

    const trend: UsageTrendBucket[] = [...trendMap.values()]
      .sort((a, b) => a.bucketStartTs - b.bucketStartTs)
      .map((entry) => {
        finalizeTotals(entry.totals)
        return {
          bucketKey: entry.bucketKey,
          bucketStartTs: entry.bucketStartTs,
          ...entry.totals
        }
      })

    const finishedAt = this.now()
    return {
      query: {
        fromTs,
        toTs,
        sources: activeSources,
        granularity,
        tzOffsetMinutes
      },
      scannedAt: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      totals: grandTotals,
      deduplicatedEvents: totalDedup,
      sources: sourceSummaries,
      byModel,
      trend
    }
  }

  private putCache(key: string, entry: CachedFileEntry): void {
    if (this.fileCache.has(key)) {
      this.fileCache.delete(key)
    } else if (this.fileCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.fileCache.keys().next().value
      if (oldestKey !== undefined) {
        this.fileCache.delete(oldestKey)
      }
    }
    this.fileCache.set(key, entry)
  }
}

function accumulateTotals(target: UsageTotals, ev: ScannedUsageEvent): void {
  target.turnCount += 1
  target.inputTokens += ev.inputTokens
  target.outputTokens += ev.outputTokens
  target.cachedReadTokens += ev.cachedReadTokens
  target.cachedWriteTokens += ev.cachedWriteTokens
  target.reasoningTokens += ev.reasoningTokens
  target.totalTokens += ev.totalTokens
}

function finalizeTotals(target: UsageTotals): void {
  target.cacheHitRate = computeCacheHitRate(target.inputTokens, target.cachedReadTokens)
}
