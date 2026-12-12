import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EngineId, RateLimitInfo, UnifiedMode, UnifiedUsage } from '@shared/events'
import { extractAgyRateLimitInfo, normalizeAgyUsage } from '@core/adapters/agy/AgyAcpAdapter'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { UTF8_BOM, computeCacheHitRate, resolveTrendBucket } from '@core/analytics/UsageAnalyticsService'
import { PatchbayDatabase } from '@core/db/Database'
import { createPatchbayPaths } from '@core/paths'
import { AgyQuotaService } from '@core/services/AgyQuotaService'
import { CodexQuotaService } from '@core/services/CodexQuotaService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildTokenBreakdownSegments,
  formatResetTime,
  formatWindowDurationMins,
  getPaginationInfo,
  resolveDateRange
} from '@renderer/utils/usageReportHelpers'

const tempDirs: string[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMockAdapter(
  engine: EngineId,
  opts: {
    rateLimit?: RateLimitInfo
    usage?: Partial<UnifiedUsage>
    responseText?: string
  } = {}
): IAgentAdapter {
  return {
    engine,
    async ensureSession(params, callbacks) {
      if (opts.rateLimit) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          rateLimit: opts.rateLimit
        })
      }
      return `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      if (opts.rateLimit) {
        callbacks.onEvent(params.sessionId, {
          type: 'session.meta',
          rateLimit: opts.rateLimit
        })
      }
      const turnId = `turn-${engine}-${Date.now()}`
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId })
      callbacks.onEvent(params.sessionId, {
        type: 'text.delta',
        text: opts.responseText ?? `mock ${engine} ok`
      })
      const usage: UnifiedUsage = {
        engine,
        inputTokens: opts.usage?.inputTokens ?? 1000,
        outputTokens: opts.usage?.outputTokens ?? 200,
        cachedReadTokens: opts.usage?.cachedReadTokens ?? 400,
        cachedWriteTokens: opts.usage?.cachedWriteTokens ?? 50,
        reasoningTokens: opts.usage?.reasoningTokens ?? 80,
        totalTokens: opts.usage?.totalTokens ?? 1200,
        contextUsed: opts.usage?.contextUsed ?? 1200,
        contextWindow: opts.usage?.contextWindow ?? 200_000
      }
      callbacks.onEvent(params.sessionId, { type: 'usage.updated', usage })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId,
        usage,
        stopReason: 'end_turn'
      })
    },
    async setMode(_sessionId: string, _mode: UnifiedMode) {},
    async respondApproval() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'mock-compact' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P2.4 Multi-Dimensional Usage Analytics, Quota Cache & Export', () => {
  it('cross-checks multi-dimensional aggregations against raw SQLite usage_records with zero error', () => {
    const dataRoot = makeTempDir('patchbay-p24-data-')
    const projDirA = makeTempDir('patchbay-p24-proj-a-')
    const projDirB = makeTempDir('patchbay-p24-proj-b-')

    const core = new PatchbayCore({ dataRoot })
    coresToDispose.push(core)

    const projA = core.createProject({ name: '游戏客户端, 主干', rootPath: projDirA })
    const projB = core.createProject({ name: '后端 "API" 服务', rootPath: projDirB })

    const s1 = core.createSession({
      projectId: projA.id,
      engine: 'agy',
      model: 'gemini-4-neon',
      title: '排查渲染管线'
    })
    const s2 = core.createSession({
      projectId: projA.id,
      engine: 'codex',
      model: 'gpt-6.2-astra',
      title: '代码只读 Review'
    })
    const s3 = core.createSession({
      projectId: projB.id,
      engine: 'agy',
      model: null,
      title: '默认模型排查'
    })

    // Seed deterministic timestamps across two distinct days and two ISO weeks
    const day1 = new Date(2026, 10, 23, 10, 0, 0).getTime() // Mon 2026-11-23 (W48)
    const day2 = new Date(2026, 10, 24, 14, 30, 0).getTime() // Tue 2026-11-24 (W48)
    const day3 = new Date(2026, 11, 2, 9, 15, 0).getTime() // Wed 2026-12-02 (W49)

    core.repo.insertUsageRecord({
      sessionId: s1.id,
      projectId: projA.id,
      engine: 'agy',
      model: 'gemini-4-neon',
      turnId: 't1',
      inputTokens: 10_000,
      outputTokens: 1_500,
      cachedReadTokens: 6_000,
      cachedWriteTokens: 400,
      reasoningTokens: 700,
      totalTokens: 11_500,
      contextUsed: 11_500,
      contextWindow: 1_048_576,
      durationMs: 1200,
      createdAt: day1
    })
    core.repo.insertUsageRecord({
      sessionId: s1.id,
      projectId: projA.id,
      engine: 'agy',
      model: 'gemini-4-neon',
      turnId: 't2',
      inputTokens: 20_000,
      outputTokens: 2_500,
      cachedReadTokens: 15_000,
      cachedWriteTokens: 100,
      reasoningTokens: 900,
      totalTokens: 22_500,
      contextUsed: 34_000,
      contextWindow: 1_048_576,
      durationMs: 1800,
      createdAt: day2
    })
    core.repo.insertUsageRecord({
      sessionId: s2.id,
      projectId: projA.id,
      engine: 'codex',
      model: 'gpt-6.2-astra',
      turnId: 't3',
      inputTokens: 26_000,
      outputTokens: 1_000,
      cachedReadTokens: 10_000,
      cachedWriteTokens: 0,
      reasoningTokens: 300,
      totalTokens: 27_000,
      contextUsed: 27_000,
      contextWindow: 258_400,
      durationMs: 900,
      createdAt: day2 + 60_000
    })
    core.repo.insertUsageRecord({
      sessionId: s3.id,
      projectId: projB.id,
      engine: 'agy',
      model: null,
      turnId: 't4',
      inputTokens: 4_000,
      outputTokens: 500,
      cachedReadTokens: 1_000,
      cachedWriteTokens: 250,
      reasoningTokens: 100,
      totalTokens: 4_500,
      contextUsed: 4_500,
      contextWindow: 1_048_576,
      durationMs: null,
      createdAt: day3
    })

    // Raw SQLite ground truth
    const raw = core.database.db
      .prepare(
        `SELECT
           COUNT(*) AS turns,
           SUM(input_tokens) AS input_t,
           SUM(output_tokens) AS output_t,
           SUM(cached_read_tokens) AS cr_t,
           SUM(cached_write_tokens) AS cw_t,
           SUM(reasoning_tokens) AS r_t,
           SUM(total_tokens) AS total_t
         FROM usage_records`
      )
      .get() as Record<string, number>

    const reportDay = core.getUsageReport({ granularity: 'day', page: 1, pageSize: 2 })
    expect(reportDay.totals.turnCount).toBe(raw.turns)
    expect(reportDay.totals.inputTokens).toBe(raw.input_t)
    expect(reportDay.totals.outputTokens).toBe(raw.output_t)
    expect(reportDay.totals.cachedReadTokens).toBe(raw.cr_t)
    expect(reportDay.totals.cachedWriteTokens).toBe(raw.cw_t)
    expect(reportDay.totals.reasoningTokens).toBe(raw.r_t)
    expect(reportDay.totals.totalTokens).toBe(raw.total_t)
    expect(reportDay.totals.cacheHitRate).toBeCloseTo(raw.cr_t / raw.input_t, 10)
    // Avg of non-null durations: (1200 + 1800 + 900) / 3 = 1300
    expect(reportDay.totals.avgDurationMs).toBe(1300)
    expect(reportDay.totalRecordCount).toBe(4)

    // Sum consistency across every breakdown dimension (zero drift)
    const sumField = <T extends { totalTokens: number; inputTokens: number; turnCount: number }>(
      arr: T[]
    ) => ({
      total: arr.reduce((a, b) => a + b.totalTokens, 0),
      input: arr.reduce((a, b) => a + b.inputTokens, 0),
      turns: arr.reduce((a, b) => a + b.turnCount, 0)
    })

    expect(sumField(reportDay.byProject)).toEqual({
      total: raw.total_t,
      input: raw.input_t,
      turns: raw.turns
    })
    expect(sumField(reportDay.bySession)).toEqual({
      total: raw.total_t,
      input: raw.input_t,
      turns: raw.turns
    })
    expect(sumField(reportDay.byEngineModel)).toEqual({
      total: raw.total_t,
      input: raw.input_t,
      turns: raw.turns
    })
    expect(sumField(reportDay.trend)).toEqual({
      total: raw.total_t,
      input: raw.input_t,
      turns: raw.turns
    })

    // NULL model normalized to 'default'
    expect(reportDay.byEngineModel.some((m) => m.engine === 'agy' && m.model === 'default')).toBe(
      true
    )

    // Daily trend buckets (3 distinct days, chronological)
    expect(reportDay.trend.map((b) => b.bucketKey)).toEqual([
      '2026-11-23',
      '2026-11-24',
      '2026-12-02'
    ])

    // Weekly trend buckets (2 ISO weeks: W48 & W49)
    const reportWeek = core.getUsageReport({ granularity: 'week' })
    expect(reportWeek.trend.map((b) => b.bucketKey)).toEqual(['2026-W48', '2026-W49'])
    expect(sumField(reportWeek.trend).total).toBe(raw.total_t)

    // Pagination checks
    expect(reportDay.records).toHaveLength(2)
    expect(reportDay.records[0].turnId).toBe('t4')
    expect(reportDay.records[1].turnId).toBe('t3')
    const page2 = core.getUsageReport({ granularity: 'day', page: 2, pageSize: 2 })
    expect(page2.records).toHaveLength(2)
    expect(page2.records[0].turnId).toBe('t2')
    expect(page2.records[1].turnId).toBe('t1')

    // Combined filter checks (including model='default' matching NULL)
    const defaultModelReport = core.getUsageReport({ engine: 'agy', model: 'default' })
    expect(defaultModelReport.totals.turnCount).toBe(1)
    expect(defaultModelReport.totals.totalTokens).toBe(4_500)

    const rangeReport = core.getUsageReport({ fromTs: day1, toTs: day2, projectId: projA.id })
    expect(rangeReport.totals.turnCount).toBe(2)
    expect(rangeReport.totals.totalTokens).toBe(34_000)

    // CSV export: UTF-8 BOM + Chinese headers + RFC 4180 quoting + full rowCount regardless of pageSize
    const csvExport = core.exportUsageReport({ page: 1, pageSize: 1 }, 'csv')
    expect(csvExport.format).toBe('csv')
    expect(csvExport.rowCount).toBe(4)
    expect(csvExport.content.startsWith(UTF8_BOM)).toBe(true)
    expect(csvExport.content).toContain('记录ID,时间,项目ID,项目名称')
    expect(csvExport.content).toContain('"游戏客户端, 主干"')
    expect(csvExport.content).toContain('"后端 ""API"" 服务"')
    const csvLines = csvExport.content.slice(1).split('\r\n')
    expect(csvLines).toHaveLength(5) // 1 header + 4 records

    // JSON export
    const jsonExport = core.exportUsageReport({ projectId: projA.id }, 'json')
    expect(jsonExport.format).toBe('json')
    expect(jsonExport.rowCount).toBe(3)
    const parsedJson = JSON.parse(jsonExport.content) as {
      totals: { totalTokens: number }
      records: Array<{ projectName: string }>
    }
    expect(parsedJson.totals.totalTokens).toBe(61_000)
    expect(parsedJson.records).toHaveLength(3)
    expect(parsedJson.records[0].projectName).toBe('游戏客户端, 主干')
  })

  it('preserves historical usage reports with zero loss after TTL cleanup and session deletion', async () => {
    const dataRoot = makeTempDir('patchbay-p24-ttl-data-')
    const projDir = makeTempDir('patchbay-p24-ttl-proj-')
    const core = new PatchbayCore({ dataRoot })
    coresToDispose.push(core)

    const proj = core.createProject({ name: '长周期项目', rootPath: projDir })
    const s1 = core.createSession({ projectId: proj.id, engine: 'agy', title: '待清理旧会话' })

    const oldTs = Date.now() - 45 * 24 * 60 * 60 * 1000
    core.repo.updateSession(s1.id, { lastActiveAt: oldTs })
    core.repo.insertUsageRecord({
      sessionId: s1.id,
      projectId: proj.id,
      engine: 'agy',
      model: 'gemini-4-neon',
      turnId: 'old-turn-1',
      inputTokens: 12_000,
      outputTokens: 3_000,
      cachedReadTokens: 9_000,
      cachedWriteTokens: 200,
      reasoningTokens: 500,
      totalTokens: 15_000,
      contextUsed: 15_000,
      contextWindow: 1_048_576,
      durationMs: 2100,
      createdAt: oldTs
    })

    // Create aged tmp file so TTL actually cleans disk cache
    core.paths.ensureSessionDirs(s1.id)
    const tmpFile = path.join(core.paths.sessionTmpDir(s1.id), 'stale.tmp')
    fs.writeFileSync(tmpFile, 'stale-cache')
    fs.utimesSync(tmpFile, new Date(oldTs), new Date(oldTs))

    const before = core.getUsageReport()
    const cleanup = await core.runTtlCleanup({ forceTmpAndTrash: true })
    expect(cleanup.removedFiles).toBeGreaterThanOrEqual(1)
    expect(fs.existsSync(tmpFile)).toBe(false)

    const afterCleanup = core.getUsageReport()
    expect(afterCleanup.totals).toEqual(before.totals)
    expect(afterCleanup.totalRecordCount).toBe(1)

    // Even deleting the session itself MUST NOT delete permanent usage_records (Invariant #9)
    await core.deleteSession(s1.id)
    const afterDelete = core.getUsageReport()
    expect(afterDelete.totals).toEqual(before.totals)
    expect(afterDelete.totalRecordCount).toBe(1)
    expect(afterDelete.bySession[0].sessionTitle).toContain('已删除会话')
  })

  it('caches latest Codex rateLimits and AGY tier metadata in PatchbayCore', async () => {
    const dataRoot = makeTempDir('patchbay-p24-quota-data-')
    const projDir = makeTempDir('patchbay-p24-quota-proj-')

    const agyMock = createMockAdapter('agy', {
      rateLimit: {
        tier: 'Google AI Ultra'
      }
    })
    const codexMock = createMockAdapter('codex', {
      rateLimit: {
        limitId: 'codex',
        planType: 'prolite',
        primary: {
          usedPercent: 18,
          windowDurationMins: 10_080,
          resetsAt: 1_796_889_440
        },
        secondary: {
          usedPercent: 4,
          windowDurationMins: 300,
          resetsAt: 1_796_300_000
        }
      }
    })

    const offlineAgyQuota = new AgyQuotaService({
      runner: async () => ({ stdout: '', stderr: 'offline', exitCode: 1 })
    })
    const offlineCodexQuota = new CodexQuotaService({
      clientOptions: {
        spawnFn: () => {
          throw new Error('offline')
        }
      }
    })

    const core = new PatchbayCore({
      dataRoot,
      adapters: { agy: agyMock, codex: codexMock },
      agyQuotaService: offlineAgyQuota,
      codexQuotaService: offlineCodexQuota
    })
    coresToDispose.push(core)

    // Initially both engines exist with null rateLimit
    const initialQuotas = await core.getEngineQuotas()
    expect(initialQuotas.map((q) => q.engine)).toEqual(['agy', 'codex'])
    expect(initialQuotas[0].rateLimit).toBeNull()
    expect(initialQuotas[1].rateLimit).toBeNull()

    const proj = core.createProject({ name: '配额测试项目', rootPath: projDir })
    const agySession = core.createSession({ projectId: proj.id, engine: 'agy', title: 'AGY 会话' })
    const codexSession = core.createSession({
      projectId: proj.id,
      engine: 'codex',
      title: 'Codex 会话'
    })

    await core.sendPrompt({ sessionId: agySession.id, text: 'hello agy' })
    await core.sendPrompt({ sessionId: codexSession.id, text: 'hello codex' })

    const quotas = await core.getEngineQuotas()
    const agySnap = quotas.find((q) => q.engine === 'agy')!
    const codexSnap = quotas.find((q) => q.engine === 'codex')!

    expect(agySnap.rateLimit?.tier).toBe('Google AI Ultra')
    expect(agySnap.sourceSessionId).toBe(agySession.id)
    expect(agySnap.updatedAt).toBeTypeOf('number')

    expect(codexSnap.rateLimit?.limitId).toBe('codex')
    expect(codexSnap.rateLimit?.planType).toBe('prolite')
    expect(codexSnap.rateLimit?.primary?.usedPercent).toBe(18)
    expect(codexSnap.rateLimit?.secondary?.usedPercent).toBe(4)
    expect(codexSnap.sourceSessionId).toBe(codexSession.id)

    // Defensive clone check: mutating returned snapshot must not corrupt internal cache
    codexSnap.rateLimit!.primary!.usedPercent = 99
    expect(
      (await core.getEngineQuotas()).find((q) => q.engine === 'codex')!.rateLimit?.primary
        ?.usedPercent
    ).toBe(18)

    // Verify AGY adapter tier extraction helper across payload shapes
    expect(extractAgyRateLimitInfo({ _meta: { tier: 'Google AI Ultra' } })?.tier).toBe(
      'Google AI Ultra'
    )
    expect(
      extractAgyRateLimitInfo({ account: { tier: 'Google AI Pro', planType: 'pro' } })
    ).toEqual({
      limitId: undefined,
      planType: 'pro',
      tier: 'Google AI Pro',
      primary: undefined,
      secondary: undefined
    })
    expect(extractAgyRateLimitInfo({ title: 'plain title only' })).toBeUndefined()
  })

  it('verifies pure trend bucketing and renderer usageReportHelpers calculations', () => {
    // 2026-01-01 is Thursday -> ISO week 2026-W01
    const jan1 = new Date(2026, 0, 1, 12, 0, 0).getTime()
    expect(resolveTrendBucket(jan1, 'day').bucketKey).toBe('2026-01-01')
    expect(resolveTrendBucket(jan1, 'week').bucketKey).toBe('2026-W01')

    // Unix seconds vs milliseconds reset time formatting
    const secStr = formatResetTime(1_796_889_440)
    const msStr = formatResetTime(1_796_889_440_000)
    expect(secStr).toBe(msStr)
    expect(secStr).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)

    expect(formatWindowDurationMins(10_080)).toBe('7 天窗口')
    expect(formatWindowDurationMins(300)).toBe('5 小时窗口')

    const now = new Date(2026, 11, 4, 15, 0, 0).getTime()
    const range7d = resolveDateRange('7d', '', '', now)
    expect(range7d.fromTs).toBe(new Date(2026, 10, 28, 0, 0, 0, 0).getTime())
    expect(range7d.toTs).toBe(new Date(2026, 11, 4, 23, 59, 59, 999).getTime())

    const segments = buildTokenBreakdownSegments({
      turnCount: 2,
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 600,
      cachedWriteTokens: 100,
      reasoningTokens: 100,
      totalTokens: 1200,
      cacheHitRate: 0.6,
      avgDurationMs: 500
    })
    expect(segments.find((s) => s.key === 'uncachedInput')?.tokens).toBe(300)
    expect(segments.find((s) => s.key === 'output')?.tokens).toBe(100)
    expect(segments.find((s) => s.key === 'reasoning')?.tokens).toBe(100)
    expect(segments.reduce((acc, s) => acc + s.tokens, 0)).toBe(1200)
    expect(segments.reduce((acc, s) => acc + s.ratio, 0)).toBeCloseTo(1, 10)

    const pageInfo = getPaginationInfo(2, 20, 45)
    expect(pageInfo).toEqual({
      page: 2,
      pageSize: 20,
      totalRecords: 45,
      totalPages: 3,
      rangeStart: 21,
      rangeEnd: 40,
      hasPrev: true,
      hasNext: true
    })
  })

  it('normalizes agy exclusive-input usage into inclusive total input without double-counting', () => {
    // Live agy acp payload: inputTokens is uncached input only, total = input + cachedRead + output
    const exclusive = normalizeAgyUsage(
      {
        inputTokens: 78_635,
        outputTokens: 8_496,
        cachedReadTokens: 810_286,
        cachedWriteTokens: 0,
        thoughtTokens: 5_683,
        totalTokens: 897_417
      },
      53_124,
      1_048_576
    )
    expect(exclusive).toEqual({
      engine: 'agy',
      inputTokens: 888_921,
      outputTokens: 8_496,
      cachedReadTokens: 810_286,
      cachedWriteTokens: 0,
      reasoningTokens: 5_683,
      totalTokens: 897_417,
      contextUsed: 53_124,
      contextWindow: 1_048_576
    })
    expect(computeCacheHitRate(exclusive!.inputTokens, exclusive!.cachedReadTokens)).toBeCloseTo(
      810_286 / 888_921,
      6
    )

    // Future-proof: if upstream already sends inclusive inputTokens (input + output === total), do not double-add
    const inclusive = normalizeAgyUsage(
      {
        inputTokens: 888_921,
        outputTokens: 8_496,
        cachedReadTokens: 810_286,
        cachedWriteTokens: 0,
        thoughtTokens: 5_683,
        totalTokens: 897_417
      },
      53_124,
      1_048_576
    )
    expect(inclusive?.inputTokens).toBe(888_921)
    expect(inclusive?.totalTokens).toBe(897_417)

    // Zero-cache first turn stays unchanged
    const zeroCache = normalizeAgyUsage({
      inputTokens: 15_794,
      outputTokens: 47,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 45,
      totalTokens: 15_841
    })
    expect(zeroCache?.inputTokens).toBe(15_794)
    expect(zeroCache?.totalTokens).toBe(15_841)
    expect(normalizeAgyUsage(undefined, undefined, undefined)).toBeUndefined()
  })

  it('idempotently migrates legacy agy usage_records on open and after backup restore', () => {
    const appData = makeTempDir('patchbay-agy-usage-mig-')
    const paths = createPatchbayPaths(appData)
    const db1 = new PatchbayDatabase(paths, false)
    const now = Date.now()

    // Insert 1 legacy agy row (exclusive input), 1 already-normalized agy row, and 1 codex row
    const insertSql = `
      INSERT INTO usage_records (
        id, session_id, project_id, engine, model, turn_id,
        input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
        reasoning_tokens, total_tokens, context_used, context_window, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    db1.db
      .prepare(insertSql)
      .run('u-agy-legacy', 's1', 'p1', 'agy', null, 't1', 78_635, 8_496, 810_286, 0, 5_683, 897_417, 53_124, 1_048_576, 1000, now)
    db1.db
      .prepare(insertSql)
      .run('u-agy-norm', 's2', 'p1', 'agy', null, 't2', 888_921, 8_496, 810_286, 0, 5_683, 897_417, 53_124, 1_048_576, 1000, now + 1)
    db1.db
      .prepare(insertSql)
      .run('u-codex', 's3', 'p1', 'codex', 'gpt-5', 't3', 26_102, 5, 9_984, 0, 0, 26_107, 26_107, 258_400, 500, now + 2)
    db1.close()

    // Reopening runs migration once
    const db2 = new PatchbayDatabase(paths, false)
    const rowsAfterFirst = db2.db
      .prepare('SELECT id, input_tokens, cached_read_tokens, total_tokens FROM usage_records ORDER BY id')
      .all() as Array<{ id: string; input_tokens: number; cached_read_tokens: number; total_tokens: number }>
    expect(rowsAfterFirst).toEqual([
      { id: 'u-agy-legacy', input_tokens: 888_921, cached_read_tokens: 810_286, total_tokens: 897_417 },
      { id: 'u-agy-norm', input_tokens: 888_921, cached_read_tokens: 810_286, total_tokens: 897_417 },
      { id: 'u-codex', input_tokens: 26_102, cached_read_tokens: 9_984, total_tokens: 26_107 }
    ])
    db2.close()

    // Reopening again must be strictly idempotent (no second addition)
    const db3 = new PatchbayDatabase(paths, false)
    const rowsAfterSecond = db3.db
      .prepare('SELECT id, input_tokens FROM usage_records WHERE id = ?')
      .get('u-agy-legacy') as { id: string; input_tokens: number }
    expect(rowsAfterSecond.input_tokens).toBe(888_921)
    db3.close()
  })
})
