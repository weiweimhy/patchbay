import type Database from 'better-sqlite3'
import { isEngineId, type EngineId } from '@shared/events'
import { mapUsageRecord, pad2, type UsageRecordRow } from '@shared/runtimeGuards'
import type {
  UsageAnalyticsQuery,
  UsageEngineModelBreakdown,
  UsageExportFormat,
  UsageExportResult,
  UsageProjectBreakdown,
  UsageReportResult,
  UsageSessionBreakdown,
  UsageTimeGranularity,
  UsageTotals,
  UsageTrendBucket
} from '@shared/types'

export const UTF8_BOM = '\uFEFF'

interface TotalsAggRow {
  turn_count: number
  input_tokens: number
  output_tokens: number
  cached_read_tokens: number
  cached_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  avg_duration_ms: number | null
}

interface ProjectBreakdownRow extends TotalsAggRow {
  project_id: string
  project_name: string | null
}

interface SessionBreakdownRow extends TotalsAggRow {
  session_id: string
  session_title: string | null
  project_id: string
  engine: EngineId
  model: string | null
  distinct_model_count: number
  last_used_at: number
}

interface EngineModelBreakdownRow extends TotalsAggRow {
  engine: EngineId
  normalized_model: string
}

interface TrendSourceRow {
  created_at: number
  input_tokens: number
  output_tokens: number
  cached_read_tokens: number
  cached_write_tokens: number
  reasoning_tokens: number
  total_tokens: number
  duration_ms: number | null
}

interface ExportUsageRow extends UsageRecordRow {
  project_name: string | null
  session_title: string | null
}

interface NormalizedUsageQuery {
  fromTs: number | null
  toTs: number | null
  projectId: string | null
  sessionId: string | null
  engine: EngineId | null
  model: string | null
  granularity: UsageTimeGranularity
  tzOffsetMinutes: number | null
  page: number
  pageSize: number
}

export function computeCacheHitRate(inputTokens: number, cachedReadTokens: number): number {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return 0
  if (!Number.isFinite(cachedReadTokens) || cachedReadTokens <= 0) return 0
  return Math.min(1, cachedReadTokens / inputTokens)
}

export function resolveTrendBucket(
  timestampMs: number,
  granularity: UsageTimeGranularity,
  tzOffsetMinutes?: number | null
): { bucketKey: string; bucketStartTs: number } {
  const hasExplicitTz =
    typeof tzOffsetMinutes === 'number' &&
    Number.isFinite(tzOffsetMinutes) &&
    Math.abs(tzOffsetMinutes) <= 840

  if (hasExplicitTz) {
    const offsetMs = Math.round(tzOffsetMinutes) * 60_000
    // Shift UTC clock by -offsetMs so UTC getters reflect the requested client timezone
    const shifted = new Date(timestampMs - offsetMs)
    const y = shifted.getUTCFullYear()
    const m = shifted.getUTCMonth()
    const day = shifted.getUTCDate()

    if (granularity === 'hour') {
      const hour = shifted.getUTCHours()
      const shiftedHourUtcMs = Date.UTC(y, m, day, hour, 0, 0, 0)
      return {
        bucketKey: `${y}-${pad2(m + 1)}-${pad2(day)} ${pad2(hour)}:00`,
        bucketStartTs: shiftedHourUtcMs + offsetMs
      }
    }

    const shiftedMidnightUtcMs = Date.UTC(y, m, day, 0, 0, 0, 0)

    if (granularity === 'day') {
      return {
        bucketKey: `${y}-${pad2(m + 1)}-${pad2(day)}`,
        bucketStartTs: shiftedMidnightUtcMs + offsetMs
      }
    }

    const dayIdx = (new Date(shiftedMidnightUtcMs).getUTCDay() + 6) % 7 // Mon=0 .. Sun=6
    const mondayUtcMs = Date.UTC(y, m, day - dayIdx, 0, 0, 0, 0)
    const thursday = new Date(mondayUtcMs + 3 * 86_400_000)
    const isoYear = thursday.getUTCFullYear()
    const jan4UtcMs = Date.UTC(isoYear, 0, 4, 0, 0, 0, 0)
    const jan4DayIdx = (new Date(jan4UtcMs).getUTCDay() + 6) % 7
    const week1MondayUtcMs = Date.UTC(isoYear, 0, 4 - jan4DayIdx, 0, 0, 0, 0)
    const weekNum = Math.round((mondayUtcMs - week1MondayUtcMs) / 604_800_000) + 1

    return {
      bucketKey: `${isoYear}-W${pad2(weekNum)}`,
      bucketStartTs: mondayUtcMs + offsetMs
    }
  }

  const d = new Date(timestampMs)

  if (granularity === 'hour') {
    const localHour = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0)
    return {
      bucketKey: `${localHour.getFullYear()}-${pad2(localHour.getMonth() + 1)}-${pad2(localHour.getDate())} ${pad2(localHour.getHours())}:00`,
      bucketStartTs: localHour.getTime()
    }
  }

  const localMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)

  if (granularity === 'day') {
    return {
      bucketKey: `${localMidnight.getFullYear()}-${pad2(localMidnight.getMonth() + 1)}-${pad2(localMidnight.getDate())}`,
      bucketStartTs: localMidnight.getTime()
    }
  }

  // ISO-8601 week anchored on Monday in local time
  const dayIdx = (localMidnight.getDay() + 6) % 7 // Mon=0 .. Sun=6
  const monday = new Date(
    localMidnight.getFullYear(),
    localMidnight.getMonth(),
    localMidnight.getDate() - dayIdx,
    0,
    0,
    0,
    0
  )
  const thursday = new Date(
    monday.getFullYear(),
    monday.getMonth(),
    monday.getDate() + 3,
    0,
    0,
    0,
    0
  )
  const isoYear = thursday.getFullYear()
  const jan4 = new Date(isoYear, 0, 4, 0, 0, 0, 0)
  const jan4DayIdx = (jan4.getDay() + 6) % 7
  const week1Monday = new Date(isoYear, 0, 4 - jan4DayIdx, 0, 0, 0, 0)
  const weekNum = Math.round((monday.getTime() - week1Monday.getTime()) / 604_800_000) + 1

  return {
    bucketKey: `${isoYear}-W${pad2(weekNum)}`,
    bucketStartTs: monday.getTime()
  }
}

const MAX_CONTINUOUS_FILL_BUCKETS = 400

function createZeroTrendBucket(bucketKey: string, bucketStartTs: number): UsageTrendBucket {
  return {
    bucketKey,
    bucketStartTs,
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

/**
 * Zero-fills continuous time buckets across `[fromTs, toTs]` (up to 400 buckets) so
 * single-day hourly curves always span `00:00..23:00` and multi-day curves never skip quiet days.
 */
export function fillContinuousTrendBuckets(
  buckets: ReadonlyArray<UsageTrendBucket>,
  options: {
    fromTs: number | null
    toTs: number | null
    granularity: UsageTimeGranularity
    tzOffsetMinutes?: number | null
  }
): UsageTrendBucket[] {
  const { fromTs, toTs, granularity, tzOffsetMinutes } = options
  if (fromTs === null || toTs === null || fromTs > toTs) {
    return [...buckets].sort((a, b) => a.bucketStartTs - b.bucketStartTs)
  }

  const byKey = new Map<string, UsageTrendBucket>()
  for (const b of buckets) {
    byKey.set(b.bucketKey, b)
  }

  const startBucket = resolveTrendBucket(fromTs, granularity, tzOffsetMinutes)
  const endBucket = resolveTrendBucket(toTs, granularity, tzOffsetMinutes)
  const stepMs =
    granularity === 'hour' ? 3_600_000 : granularity === 'week' ? 604_800_000 : 86_400_000
  const approxCount = Math.floor((endBucket.bucketStartTs - startBucket.bucketStartTs) / stepMs) + 1
  if (approxCount <= 0 || approxCount > MAX_CONTINUOUS_FILL_BUCKETS) {
    return [...buckets].sort((a, b) => a.bucketStartTs - b.bucketStartTs)
  }

  const seeded = new Map<string, UsageTrendBucket>()
  // Step using noon/mid-bucket probe so DST transitions never duplicate or skip a local calendar day
  const probeOffsetMs = granularity === 'hour' ? 1_800_000 : 43_200_000
  let cursorTs = startBucket.bucketStartTs
  let guard = 0
  while (cursorTs <= endBucket.bucketStartTs && guard < MAX_CONTINUOUS_FILL_BUCKETS) {
    guard += 1
    const resolved = resolveTrendBucket(cursorTs, granularity, tzOffsetMinutes)
    if (!seeded.has(resolved.bucketKey)) {
      seeded.set(
        resolved.bucketKey,
        byKey.get(resolved.bucketKey) ??
          createZeroTrendBucket(resolved.bucketKey, resolved.bucketStartTs)
      )
    }
    const nextProbe = resolveTrendBucket(
      resolved.bucketStartTs + stepMs + (granularity === 'hour' ? 0 : probeOffsetMs),
      granularity,
      tzOffsetMinutes
    )
    if (nextProbe.bucketStartTs <= resolved.bucketStartTs) break
    cursorTs = nextProbe.bucketStartTs
  }
  // Ensure any existing buckets outside/on boundary are preserved
  for (const [k, b] of byKey.entries()) {
    if (!seeded.has(k)) seeded.set(k, b)
  }

  return [...seeded.values()].sort((a, b) => a.bucketStartTs - b.bucketStartTs)
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const str = typeof value === 'string' && /^\s*[=+\-@]/.test(value) ? "'" + value : String(value)
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function mapTotals(row: TotalsAggRow | undefined): UsageTotals {
  const turnCount = row?.turn_count ?? 0
  const inputTokens = row?.input_tokens ?? 0
  const outputTokens = row?.output_tokens ?? 0
  const cachedReadTokens = row?.cached_read_tokens ?? 0
  const cachedWriteTokens = row?.cached_write_tokens ?? 0
  const reasoningTokens = row?.reasoning_tokens ?? 0
  const totalTokens = row?.total_tokens ?? 0
  const avgDurationMs =
    row?.avg_duration_ms !== null &&
    row?.avg_duration_ms !== undefined &&
    Number.isFinite(row.avg_duration_ms)
      ? Math.round(row.avg_duration_ms)
      : null

  return {
    turnCount,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cachedReadTokens),
    avgDurationMs
  }
}

function normalizeQuery(query?: UsageAnalyticsQuery): NormalizedUsageQuery {
  const fromTs =
    typeof query?.fromTs === 'number' && Number.isFinite(query.fromTs)
      ? Math.floor(query.fromTs)
      : null
  const toTs =
    typeof query?.toTs === 'number' && Number.isFinite(query.toTs)
      ? Math.floor(query.toTs)
      : null
  const projectId =
    typeof query?.projectId === 'string' && query.projectId.trim() ? query.projectId.trim() : null
  const sessionId =
    typeof query?.sessionId === 'string' && query.sessionId.trim() ? query.sessionId.trim() : null
  const engine: EngineId | null =
    isEngineId(query?.engine) ? query.engine : null
  const model =
    typeof query?.model === 'string' && query.model.trim() ? query.model.trim() : null
  const granularity: UsageTimeGranularity =
    query?.granularity === 'hour' || query?.granularity === 'week' ? query.granularity : 'day'
  const tzOffsetMinutes =
    typeof query?.tzOffsetMinutes === 'number' &&
    Number.isFinite(query.tzOffsetMinutes) &&
    Math.abs(query.tzOffsetMinutes) <= 840
      ? Math.round(query.tzOffsetMinutes)
      : null
  const rawPage = typeof query?.page === 'number' && Number.isFinite(query.page) ? query.page : 1
  const rawPageSize =
    typeof query?.pageSize === 'number' && Number.isFinite(query.pageSize) ? query.pageSize : 50

  return {
    fromTs,
    toTs,
    projectId,
    sessionId,
    engine,
    model,
    granularity,
    tzOffsetMinutes,
    page: Math.max(1, Math.floor(rawPage)),
    pageSize: Math.min(200, Math.max(1, Math.floor(rawPageSize)))
  }
}

function buildWhereClause(query: NormalizedUsageQuery): { sql: string; params: unknown[] } {
  const conditions: string[] = []
  const params: unknown[] = []

  if (query.fromTs !== null) {
    conditions.push('u.created_at >= ?')
    params.push(query.fromTs)
  }
  if (query.toTs !== null) {
    conditions.push('u.created_at <= ?')
    params.push(query.toTs)
  }
  if (query.projectId !== null) {
    conditions.push('u.project_id = ?')
    params.push(query.projectId)
  }
  if (query.sessionId !== null) {
    conditions.push('u.session_id = ?')
    params.push(query.sessionId)
  }
  if (query.engine !== null) {
    conditions.push('u.engine = ?')
    params.push(query.engine)
  }
  if (query.model !== null) {
    if (query.model === 'default') {
      conditions.push("(u.model IS NULL OR TRIM(u.model) = '' OR u.model = 'default')")
    } else {
      conditions.push('u.model = ?')
      params.push(query.model)
    }
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params
  }
}

function formatExportTimestamp(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function formatFileStamp(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

const TOTALS_SELECT_SQL = `
  COUNT(*) AS turn_count,
  COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
  COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
  COALESCE(SUM(u.cached_read_tokens), 0) AS cached_read_tokens,
  COALESCE(SUM(u.cached_write_tokens), 0) AS cached_write_tokens,
  COALESCE(SUM(u.reasoning_tokens), 0) AS reasoning_tokens,
  COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
  AVG(u.duration_ms) AS avg_duration_ms
`

/**
 * Pure Node.js multi-dimensional Token ledger analytics & export service (zero Electron imports).
 * Reads permanent `usage_records` directly from SQLite so historical stats survive TTL cleanup
 * and even session/project deletion.
 */
export class UsageAnalyticsService {
  constructor(private readonly db: Database.Database) {}

  getReport(query?: UsageAnalyticsQuery): UsageReportResult {
    return this.db.transaction(() => {
      const normalized = normalizeQuery(query)
      const { sql: whereSql, params } = buildWhereClause(normalized)

      const totalsRow = this.db
      .prepare(`SELECT ${TOTALS_SELECT_SQL} FROM usage_records u ${whereSql}`)
      .get(...params) as TotalsAggRow | undefined
    const totals = mapTotals(totalsRow)

    const projectRows = this.db
      .prepare(
        `SELECT
           u.project_id AS project_id,
           MAX(p.name) AS project_name,
           ${TOTALS_SELECT_SQL}
         FROM usage_records u
         LEFT JOIN projects p ON p.id = u.project_id
         ${whereSql}
         GROUP BY u.project_id
         ORDER BY total_tokens DESC, u.project_id ASC`
      )
      .all(...params) as ProjectBreakdownRow[]

    const byProject: UsageProjectBreakdown[] = projectRows.map((row) => ({
      ...mapTotals(row),
      projectId: row.project_id,
      projectName: row.project_name?.trim() || `已删除项目 (${row.project_id.slice(0, 8)})`
    }))

    const sessionRows = this.db
      .prepare(
        `SELECT
           u.session_id AS session_id,
           MAX(s.title) AS session_title,
           MAX(u.project_id) AS project_id,
           MAX(u.engine) AS engine,
           COALESCE(MAX(u.model), MAX(s.model)) AS model,
           COUNT(DISTINCT NULLIF(TRIM(u.model), '')) AS distinct_model_count,
           MAX(u.created_at) AS last_used_at,
           ${TOTALS_SELECT_SQL}
         FROM usage_records u
         LEFT JOIN sessions s ON s.id = u.session_id
         ${whereSql}
         GROUP BY u.session_id
         ORDER BY total_tokens DESC, last_used_at DESC`
      )
      .all(...params) as SessionBreakdownRow[]

    const bySession: UsageSessionBreakdown[] = sessionRows.map((row) => {
      const distinctCount = Number(row.distinct_model_count ?? 0)
      const displayModel =
        distinctCount > 1 && row.model
          ? `${row.model} (+${distinctCount - 1})`
          : row.model
      return {
        ...mapTotals(row),
        sessionId: row.session_id,
        sessionTitle: row.session_title?.trim() || `已删除会话 (${row.session_id.slice(0, 8)})`,
        projectId: row.project_id,
        engine: row.engine,
        model: displayModel,
        ...(distinctCount > 0 ? { distinctModelCount: distinctCount } : {}),
        lastUsedAt: row.last_used_at
      }
    })

    const engineModelRows = this.db
      .prepare(
        `SELECT
           u.engine AS engine,
           CASE
             WHEN u.model IS NULL OR TRIM(u.model) = '' THEN 'default'
             ELSE u.model
           END AS normalized_model,
           ${TOTALS_SELECT_SQL}
         FROM usage_records u
         ${whereSql}
         GROUP BY u.engine, normalized_model
         ORDER BY total_tokens DESC, u.engine ASC, normalized_model ASC`
      )
      .all(...params) as EngineModelBreakdownRow[]

    const byEngineModel: UsageEngineModelBreakdown[] = engineModelRows.map((row) => ({
      ...mapTotals(row),
      engine: row.engine,
      model: row.normalized_model
    }))

    const trendRows = this.db
      .prepare(
        `SELECT
           u.created_at,
           u.input_tokens,
           u.output_tokens,
           u.cached_read_tokens,
           u.cached_write_tokens,
           u.reasoning_tokens,
           u.total_tokens,
           u.duration_ms
         FROM usage_records u
         ${whereSql}
         ORDER BY u.created_at ASC`
      )
      .all(...params) as TrendSourceRow[]

    const rawTrend = this.buildTrendBuckets(
      trendRows,
      normalized.granularity,
      normalized.tzOffsetMinutes
    )
    const trend =
      normalized.fromTs !== null && normalized.toTs !== null && rawTrend.length > 0
        ? fillContinuousTrendBuckets(rawTrend, {
            fromTs: normalized.fromTs,
            toTs: normalized.toTs,
            granularity: normalized.granularity,
            tzOffsetMinutes: normalized.tzOffsetMinutes
          })
        : rawTrend

    const offset = (normalized.page - 1) * normalized.pageSize
    const recordRows = this.db
      .prepare(
        `SELECT u.*
         FROM usage_records u
         ${whereSql}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, normalized.pageSize, offset) as UsageRecordRow[]

      return {
        query: normalized,
        totals,
        byProject,
        bySession,
        byEngineModel,
        trend,
        records: recordRows.map(mapUsageRecord),
        totalRecordCount: totals.turnCount
      }
    })()
  }

  exportReport(
    query: UsageAnalyticsQuery,
    format: UsageExportFormat,
    now = Date.now()
  ): UsageExportResult {
    const normalized = normalizeQuery(query)
    const { sql: whereSql, params } = buildWhereClause(normalized)

    const { allRows, report } = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT
             u.*,
             p.name AS project_name,
             s.title AS session_title
           FROM usage_records u
           LEFT JOIN projects p ON p.id = u.project_id
           LEFT JOIN sessions s ON s.id = u.session_id
           ${whereSql}
           ORDER BY u.created_at DESC, u.id DESC`
        )
        .all(...params) as ExportUsageRow[]
      const summaryReport =
        format === 'json' ? this.getReport({ ...normalized, page: 1, pageSize: 1 }) : null
      return { allRows: rows, report: summaryReport }
    })()

    const stamp = formatFileStamp(now)

    if (format === 'json' && report) {
      const payload = {
        exportedAt: new Date(now).toISOString(),
        query: report.query,
        totals: report.totals,
        byProject: report.byProject,
        bySession: report.bySession,
        byEngineModel: report.byEngineModel,
        trend: report.trend,
        records: allRows.map((row) => ({
          ...mapUsageRecord(row),
          projectName: row.project_name?.trim() || `已删除项目 (${row.project_id.slice(0, 8)})`,
          sessionTitle: row.session_title?.trim() || `已删除会话 (${row.session_id.slice(0, 8)})`
        }))
      }
      return {
        format: 'json',
        fileName: `patchbay-usage-${stamp}.json`,
        content: JSON.stringify(payload, null, 2),
        rowCount: allRows.length
      }
    }

    const headers = [
      '记录ID',
      '时间',
      '项目ID',
      '项目名称',
      '会话ID',
      '会话标题',
      '引擎',
      '模型',
      '回合ID',
      '输入Tokens',
      '输出Tokens',
      '缓存读取Tokens',
      '缓存写入Tokens',
      '推理Tokens',
      '总Tokens',
      '缓存命中率',
      '上下文已用',
      '上下文窗口',
      '耗时(ms)'
    ]

    const lines: string[] = [headers.map(escapeCsvCell).join(',')]
    for (const row of allRows) {
      const projectName = row.project_name?.trim() || `已删除项目 (${row.project_id.slice(0, 8)})`
      const sessionTitle = row.session_title?.trim() || `已删除会话 (${row.session_id.slice(0, 8)})`
      const hitRatePct = `${(computeCacheHitRate(row.input_tokens, row.cached_read_tokens) * 100).toFixed(2)}%`
      const cols = [
        row.id,
        formatExportTimestamp(row.created_at),
        row.project_id,
        projectName,
        row.session_id,
        sessionTitle,
        row.engine,
        row.model?.trim() || 'default',
        row.turn_id ?? '',
        row.input_tokens,
        row.output_tokens,
        row.cached_read_tokens,
        row.cached_write_tokens,
        row.reasoning_tokens,
        row.total_tokens,
        hitRatePct,
        row.context_used ?? '',
        row.context_window ?? '',
        row.duration_ms ?? ''
      ]
      lines.push(cols.map(escapeCsvCell).join(','))
    }

    return {
      format: 'csv',
      fileName: `patchbay-usage-${stamp}.csv`,
      content: `${UTF8_BOM}${lines.join('\r\n')}`,
      rowCount: allRows.length
    }
  }

  private buildTrendBuckets(
    rows: TrendSourceRow[],
    granularity: UsageTimeGranularity,
    tzOffsetMinutes?: number | null
  ): UsageTrendBucket[] {
    const map = new Map<
      string,
      {
        bucketKey: string
        bucketStartTs: number
        turnCount: number
        inputTokens: number
        outputTokens: number
        cachedReadTokens: number
        cachedWriteTokens: number
        reasoningTokens: number
        totalTokens: number
        durationSum: number
        durationCount: number
      }
    >()

    for (const row of rows) {
      const { bucketKey, bucketStartTs } = resolveTrendBucket(
        row.created_at,
        granularity,
        tzOffsetMinutes
      )
      let acc = map.get(bucketKey)
      if (!acc) {
        acc = {
          bucketKey,
          bucketStartTs,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          durationSum: 0,
          durationCount: 0
        }
        map.set(bucketKey, acc)
      }
      acc.turnCount += 1
      acc.inputTokens += row.input_tokens
      acc.outputTokens += row.output_tokens
      acc.cachedReadTokens += row.cached_read_tokens
      acc.cachedWriteTokens += row.cached_write_tokens
      acc.reasoningTokens += row.reasoning_tokens
      acc.totalTokens += row.total_tokens
      if (row.duration_ms !== null && Number.isFinite(row.duration_ms)) {
        acc.durationSum += row.duration_ms
        acc.durationCount += 1
      }
    }

    return [...map.values()]
      .sort((a, b) => a.bucketStartTs - b.bucketStartTs)
      .map((acc) => ({
        bucketKey: acc.bucketKey,
        bucketStartTs: acc.bucketStartTs,
        turnCount: acc.turnCount,
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        cachedReadTokens: acc.cachedReadTokens,
        cachedWriteTokens: acc.cachedWriteTokens,
        reasoningTokens: acc.reasoningTokens,
        totalTokens: acc.totalTokens,
        cacheHitRate: computeCacheHitRate(acc.inputTokens, acc.cachedReadTokens),
        avgDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSum / acc.durationCount) : null
      }))
  }
}
