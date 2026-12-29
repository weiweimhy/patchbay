import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatModelDisplayName,
  normalizeCodexModel,
  resolveAntigravityModelInfo
} from '@core/analytics/antigravityModels'
import {
  decodeWorkspaceUris,
  parseGenMetadataProto,
  parseStepMetadataProto,
  tryParseUsageProto,
  UNASSIGNED_WORKSPACE_KEY
} from '@core/analytics/antigravityProtobuf'
import { LocalUsageScannerService } from '@core/analytics/LocalUsageScannerService'
import {
  fillContinuousTrendBuckets,
  resolveTrendBucket
} from '@core/analytics/UsageAnalyticsService'
import {
  buildMonotoneSvgPath,
  computeNiceAxisMax
} from '../src/renderer/utils/usageMonotoneMath'
import {
  buildTrendChartModel,
  isSingleDayDateSelection,
  resolveBucketDrillDateRange,
  resolveDateRange
} from '../src/renderer/utils/usageReportHelpers'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// Minimal protobuf wire encoder for test fixtures
function encodeVarint(value: number | bigint): Buffer {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  const bytes: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    bytes.push(b)
  } while (v > 0n)
  return Buffer.from(bytes)
}

function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType)
}

function fieldVarint(fieldNumber: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)])
}

function fieldBytes(fieldNumber: number, payload: Buffer | string): Buffer {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(buf.length), buf])
}

function buildUsageProto(opts: {
  modelEnum?: number
  input?: number
  rawCombinedOutput?: number
  cacheWrite?: number
  cacheRead?: number
  messageId?: string
  thinking?: number
  responseOutput?: number
}): Buffer {
  const parts: Buffer[] = []
  if (opts.modelEnum !== undefined) parts.push(fieldVarint(1, opts.modelEnum))
  if (opts.input !== undefined) parts.push(fieldVarint(2, opts.input))
  if (opts.rawCombinedOutput !== undefined) parts.push(fieldVarint(3, opts.rawCombinedOutput))
  if (opts.cacheWrite !== undefined) parts.push(fieldVarint(4, opts.cacheWrite))
  if (opts.cacheRead !== undefined) parts.push(fieldVarint(5, opts.cacheRead))
  if (opts.messageId !== undefined) parts.push(fieldBytes(7, opts.messageId))
  if (opts.thinking !== undefined) parts.push(fieldVarint(9, opts.thinking))
  if (opts.responseOutput !== undefined) parts.push(fieldVarint(10, opts.responseOutput))
  return Buffer.concat(parts)
}

function buildStepMetadataProto(tsMs: number, usageBuf?: Buffer, fallbackModelEnum?: number): Buffer {
  const secs = Math.floor(tsMs / 1000)
  const nanos = (tsMs % 1000) * 1_000_000
  const tsBuf = Buffer.concat([fieldVarint(1, secs), fieldVarint(2, nanos)])
  const parts: Buffer[] = [fieldBytes(1, tsBuf)]
  if (usageBuf) parts.push(fieldBytes(9, usageBuf))
  if (fallbackModelEnum !== undefined) parts.push(fieldVarint(11, fallbackModelEnum))
  return Buffer.concat(parts)
}

function buildGenMetadataProto(opts: {
  stepIndices: number[]
  modelEnumNumeric?: number
  responseModel?: string
  friendlyModel?: string
  usageBuf?: Buffer
}): Buffer {
  const innerParts: Buffer[] = []
  if (opts.modelEnumNumeric !== undefined) innerParts.push(fieldVarint(3, opts.modelEnumNumeric))
  if (opts.usageBuf) innerParts.push(fieldBytes(4, opts.usageBuf))
  if (opts.responseModel) innerParts.push(fieldBytes(19, opts.responseModel))
  if (opts.friendlyModel) innerParts.push(fieldBytes(21, opts.friendlyModel))
  const packedSteps = Buffer.concat(opts.stepIndices.map((s) => encodeVarint(s)))
  return Buffer.concat([
    fieldBytes(1, Buffer.concat(innerParts)),
    fieldBytes(2, packedSteps)
  ])
}

function createAgyConversationDb(
  dbPath: string,
  steps: Array<{ idx: number; stepType: number; metadata: Buffer }>,
  genBlobs: Buffer[] = []
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB);
  `)
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)')
  for (const s of steps) {
    insStep.run(s.idx, s.stepType, s.metadata)
  }
  const insGen = db.prepare('INSERT INTO gen_metadata (data) VALUES (?)')
  for (const g of genBlobs) {
    insGen.run(g)
  }
  db.close()
}

function createAgySummariesDb(
  dbPath: string,
  rows: Array<{
    id: string
    title?: string
    workspaceUris?: string
    parentId?: string
    nestingDepth?: number
    lastModifiedTime?: string
  }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER
    );
  `)
  const ins = db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, project_id, agent_name, parent_conversation_id, nesting_depth)
     VALUES (?, ?, '', 1, ?, ?, '', '', '', ?, ?)`
  )
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? '',
      r.lastModifiedTime ?? '2026-12-29T08:00:00Z',
      r.workspaceUris ?? '',
      r.parentId ?? '',
      r.nestingDepth ?? 0
    )
  }
  db.close()
}

describe('Cockpit Tools Protobuf, Model & Workspace Decoders', () => {
  it('decodes Antigravity usage protobuf without double-counting thinking + response output', () => {
    // f3 = 1000 (raw combined), f9 = 350 (thinking), f10 absent -> responseOutput = 650
    const buf1 = buildUsageProto({
      modelEnum: 1532,
      input: 1200,
      rawCombinedOutput: 1000,
      cacheWrite: 100,
      cacheRead: 5000,
      messageId: 'msg-abc-1',
      thinking: 350
    })
    const u1 = tryParseUsageProto(buf1)
    expect(u1).not.toBeNull()
    expect(u1?.modelEnum).toBe(1532)
    expect(u1?.uncachedInputTokens).toBe(1200)
    expect(u1?.cacheReadTokens).toBe(5000)
    expect(u1?.cacheWriteTokens).toBe(100)
    expect(u1?.thinkingTokens).toBe(350)
    expect(u1?.responseOutputTokens).toBe(650)
    expect(u1?.totalTokens).toBe(1200 + 650 + 350 + 5000 + 100)
    expect(u1?.messageId).toBe('msg-abc-1')

    // Explicit f10 overrides f3 subtraction
    const buf2 = buildUsageProto({
      input: 500,
      rawCombinedOutput: 999,
      thinking: 300,
      responseOutput: 400
    })
    const u2 = tryParseUsageProto(buf2)
    expect(u2?.responseOutputTokens).toBe(400)
    expect(u2?.totalTokens).toBe(500 + 400 + 300)
  })

  it('decodes step metadata, gen metadata, model aliases and percent-encoded Chinese workspace URIs', () => {
    const ts = Date.parse('2026-12-29T06:30:00.250Z')
    const stepMeta = parseStepMetadataProto(
      buildStepMetadataProto(ts, buildUsageProto({ modelEnum: 1556, input: 100, responseOutput: 50 }), 1556)
    )
    expect(stepMeta.timestampMs).toBe(ts)
    expect(stepMeta.usage?.totalTokens).toBe(150)

    const genMeta = parseGenMetadataProto(
      buildGenMetadataProto({
        stepIndices: [1, 3],
        modelEnumNumeric: 1427,
        responseModel: 'gemini-4-neon',
        friendlyModel: 'Gemini Neon (High)'
      })
    )
    expect(genMeta.stepIndices).toEqual([1, 3])
    expect(genMeta.responseModel).toBe('gemini-4-neon')

    // Stale enum 1427 (carbon) conflicts with responseModel gemini-4-neon -> family check resolves neon
    const resolved = resolveAntigravityModelInfo({
      rawModelEnum: '1427',
      responseModel: 'gemini-4-neon'
    })
    expect(resolved.modelId).toBe('gemini-4-neon')
    expect(formatModelDisplayName('gemini-4-helium-high')).toBe('Gemini Helium (High)')
    expect(normalizeCodexModel('openai/gpt-5.3-codex-2026-11-18')).toBe('gpt-5.3-codex')

    const ws = decodeWorkspaceUris('["file:///D:/WorkSapce/%E9%A1%B9%E7%9B%AE/patchbay"]')
    expect(ws.workspacePath).toBe('D:\\WorkSapce\\项目\\patchbay')
    expect(ws.workspaceName).toBe('patchbay')
    expect(decodeWorkspaceUris('[]').workspaceKey).toBe(UNASSIGNED_WORKSPACE_KEY)
  })
})

describe('LocalUsageScannerService Cockpit Tools Parity', () => {
  it('scans Antigravity SQLite DBs + summaries + cross-fork message_id dedup + companion merge + Codex archived_sessions + fork replay skip', async () => {
    const root = makeTempDir('patchbay-cockpit-parity-')
    const agyCli = path.join(root, 'antigravity-cli')
    const agyDesktop = path.join(root, 'antigravity')
    const codexHome = path.join(root, '.codex')
    const codexSessions = path.join(codexHome, 'sessions')
    const codexArchived = path.join(codexHome, 'archived_sessions')
    const cacheFilePath = path.join(root, 'scan-cache.json')

    const ts1 = Date.parse('2026-12-29T01:15:00Z') // 09:15 UTC+8
    const ts2 = Date.parse('2026-12-29T02:20:00Z') // 10:20 UTC+8
    const ts3 = Date.parse('2026-12-29T03:30:00Z') // 11:30 UTC+8

    // Antigravity CLI: parent conv-parent (workspace=patchbay) + child conv-child (inherits workspace, replays msg-1 + adds msg-2)
    createAgySummariesDb(path.join(agyCli, 'conversation_summaries.db'), [
      {
        id: 'conv-parent',
        title: 'Root Chat',
        workspaceUris: '["file:///D:/WorkSapce/apps/patchbay"]'
      },
      {
        id: 'conv-child',
        title: 'Forked Subagent',
        workspaceUris: '',
        parentId: 'conv-parent',
        nestingDepth: 1
      }
    ])

    const msg1Meta = buildStepMetadataProto(
      ts1,
      buildUsageProto({
        modelEnum: 1532, // gemini-4-neon-high
        input: 1000,
        cacheRead: 4000,
        thinking: 200,
        rawCombinedOutput: 500, // responseOutput = 300, thinking = 200 -> combined output = 500
        messageId: 'msg-shared-1'
      })
    )
    const msg2Meta = buildStepMetadataProto(
      ts2,
      buildUsageProto({
        modelEnum: 1556, // gemini-4-helium-high
        input: 500,
        cacheRead: 1500,
        thinking: 100,
        responseOutput: 200, // combined output = 300
        messageId: 'msg-child-2'
      })
    )

    createAgyConversationDb(path.join(agyCli, 'conversations', 'conv-parent.db'), [
      { idx: 1, stepType: 15, metadata: msg1Meta }
    ])
    createAgyConversationDb(path.join(agyCli, 'conversations', 'conv-child.db'), [
      { idx: 1, stepType: 15, metadata: msg1Meta }, // duplicated from parent via message_id
      { idx: 2, stepType: 15, metadata: msg2Meta }
    ])

    // Duplicate copy of conv-parent in agy-desktop -> companion merge must NOT double-count it
    createAgyConversationDb(path.join(agyDesktop, 'conversations', 'conv-parent.db'), [
      { idx: 1, stepType: 15, metadata: msg1Meta }
    ])

    // Codex sessions (parent thread) + archived_sessions (forked child replaying parent event + 1 new turn)
    fs.mkdirSync(path.join(codexSessions, '2026', '12', '29'), { recursive: true })
    fs.mkdirSync(codexArchived, { recursive: true })
    const parentUuid = '11111111-1111-4111-8111-111111111111'
    const childUuid = '22222222-2222-4222-8222-222222222222'

    const sharedCodexTokenLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-29T02:10:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1200 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 1200 }
        }
      }
    })

    fs.writeFileSync(
      path.join(codexSessions, '2026', '12', '29', `rollout-2026-12-29-${parentUuid}.jsonl`),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-29T02:00:00Z',
          payload: { id: parentUuid, cwd: 'D:\\WorkSapce\\apps\\patchbay' }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-29T02:00:01Z',
          payload: { model: 'openai/gpt-5.3-codex-2026-11-18' }
        }),
        sharedCodexTokenLine,
        // Exact duplicate snapshot (e.g. rate-limit refresh) -> ignored
        sharedCodexTokenLine
      ].join('\n'),
      'utf8'
    )

    fs.writeFileSync(
      path.join(codexArchived, `rollout-2026-12-29-${childUuid}.jsonl`),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-29T03:00:00Z',
          payload: {
            id: childUuid,
            forked_from_id: parentUuid,
            cwd: 'D:\\WorkSapce\\apps\\side-app'
          }
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: '2026-12-29T03:00:01Z',
          payload: { model: 'gpt-5.3-codex' }
        }),
        // Replayed parent snapshot -> must be skipped via fork prefix dedup
        sharedCodexTokenLine,
        // New turn in forked archived session (+600 tokens)
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(ts3).toISOString(),
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1500, cached_input_tokens: 900, output_tokens: 300, reasoning_output_tokens: 80, total_tokens: 1800 },
              last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 100, reasoning_output_tokens: 30, total_tokens: 600 }
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const scanner = new LocalUsageScannerService({
      roots: {
        'agy-cli': agyCli,
        'agy-desktop': agyDesktop,
        'codex-cli': codexSessions
      },
      cacheFilePath
    })

    // Query single day in UTC+8 (-480) with hourly granularity -> 24 continuous buckets
    const dayStartUtc8 = Date.parse('2026-12-28T16:00:00.000Z')
    const dayEndUtc8 = Date.parse('2026-12-29T15:59:59.999Z')
    const res = await scanner.scan({
      fromTs: dayStartUtc8,
      toTs: dayEndUtc8,
      granularity: 'hour',
      tzOffsetMinutes: -480
    })

    // AGY: msg1 (5500) + msg2 (2300) = 7800 (1 msg_id dedup, 0 companion double-count)
    // Codex: parent (1200) + archived child new turn (600) = 1800 (1 fork replay dedup)
    // Total = 9600
    expect(res.totals.totalTokens).toBe(9_600)
    expect(res.totals.reasoningTokens).toBe(200 + 100 + 50 + 30)
    expect(res.deduplicatedEvents).toBe(2)
    expect(res.trend).toHaveLength(24)
    expect(res.trend[0]?.bucketKey).toBe('2026-12-29 00:00')
    expect(res.trend[9]?.totalTokens).toBe(5_500) // 09:15 UTC+8
    expect(res.trend[10]?.totalTokens).toBe(2_300 + 1_200) // 10:10 + 10:20 UTC+8
    expect(res.trend[11]?.totalTokens).toBe(600) // 11:30 UTC+8

    // By Project: patchbay = 5500 + 2300 (inherited!) + 1200 = 9000; side-app = 600
    expect(res.byProject).toHaveLength(2)
    expect(res.byProject[0]?.projectName).toBe('patchbay')
    expect(res.byProject[0]?.totalTokens).toBe(9_000)
    expect(res.byProject[1]?.projectName).toBe('side-app')
    expect(res.byProject[1]?.totalTokens).toBe(600)

    // By Model: canonical IDs + display names
    expect(res.byModel.map((m) => `${m.engine}:${m.model}`)).toEqual([
      'agy:gemini-4-neon-high',
      'agy:gemini-4-helium-high',
      'codex:gpt-5.3-codex'
    ])
    expect(res.byModel[0]?.displayName).toBe('Gemini 4 Neon (High)')
    expect(res.byModel[1]?.displayName).toBe('Gemini Helium (High)')

    // Disk cache persisted & reloads cleanly on a fresh scanner instance
    expect(fs.existsSync(cacheFilePath)).toBe(true)
    const scanner2 = new LocalUsageScannerService({
      roots: {
        'agy-cli': agyCli,
        'agy-desktop': agyDesktop,
        'codex-cli': codexSessions
      },
      cacheFilePath
    })
    const resFiltered = await scanner2.scan({
      fromTs: dayStartUtc8,
      toTs: dayEndUtc8,
      granularity: 'hour',
      tzOffsetMinutes: -480,
      projectKey: res.byProject[1]!.projectKey
    })
    expect(resFiltered.totals.totalTokens).toBe(600)
    expect(resFiltered.availableProjects).toHaveLength(2)
  })
})

describe('Hourly / Continuous Bucketing & Monotone Spline Helpers', () => {
  it('fills continuous 24h hourly buckets and multi-day buckets cleanly', () => {
    const start = Date.parse('2026-12-29T00:00:00Z')
    const end = Date.parse('2026-12-29T23:59:59Z')
    const b = resolveTrendBucket(Date.parse('2026-12-29T14:25:00Z'), 'hour', 0)
    expect(b.bucketKey).toBe('2026-12-29 14:00')

    const filled = fillContinuousTrendBuckets(
      [
        {
          bucketKey: b.bucketKey,
          bucketStartTs: b.bucketStartTs,
          turnCount: 3,
          inputTokens: 1000,
          outputTokens: 200,
          cachedReadTokens: 400,
          cachedWriteTokens: 0,
          reasoningTokens: 50,
          totalTokens: 1200,
          cacheHitRate: 0.4,
          avgDurationMs: null
        }
      ],
      { fromTs: start, toTs: end, granularity: 'hour', tzOffsetMinutes: 0 }
    )
    expect(filled).toHaveLength(24)
    expect(filled[14]?.totalTokens).toBe(1200)
    expect(filled[0]?.totalTokens).toBe(0)

    const barModel = buildTrendChartModel(filled)
    expect(barModel.bars[14]?.shortLabel).toBe('14:00')
  })

  it('builds smooth monotone SVG paths, nice axis bounds, and single-day/month range presets', () => {
    const pathD = buildMonotoneSvgPath(
      [
        { x: 0, y: 100 },
        { x: 50, y: 20 },
        { x: 100, y: 80 },
        { x: 150, y: 100 }
      ],
      0,
      100
    )
    expect(pathD.startsWith('M 0.00 100.00 C ')).toBe(true)
    expect(pathD).not.toContain('NaN')
    expect(computeNiceAxisMax(135_000)).toBe(200_000)
    expect(computeNiceAxisMax(420)).toBe(500)

    expect(isSingleDayDateSelection('today', '', '')).toBe(true)
    expect(isSingleDayDateSelection('custom', '2026-12-29', '2026-12-29')).toBe(true)
    expect(isSingleDayDateSelection('custom', '2026-12-20', '2026-12-29')).toBe(false)
    expect(isSingleDayDateSelection('7d', '', '')).toBe(false)

    const monthRange = resolveDateRange('month', '', '', new Date(2026, 11, 29, 15, 0, 0).getTime())
    expect(new Date(monthRange.fromTs!).getDate()).toBe(1)
    expect(new Date(monthRange.toTs!).getDate()).toBe(29)
    expect(
      resolveBucketDrillDateRange({ bucketKey: '2026-12-29 14:00', bucketStartTs: Date.now() }, 'hour')
    ).toBeNull()
  })

  it('hydrates deferred older Codex parent rollouts in 7d view so forked children never double-count parent turns', async () => {
    const tmp = makeTempDir('pb-codex-7d-fork-')
    const codexSessions = path.join(tmp, 'codex-home', 'sessions')
    fs.mkdirSync(path.join(codexSessions, '2026', '12', '10'), { recursive: true })
    fs.mkdirSync(path.join(codexSessions, '2026', '12', '29'), { recursive: true })

    const parentUuid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const childUuid = 'bbbbbbbb-2222-4222-8222-222222222222'
    const parentFile = path.join(codexSessions, '2026', '12', '10', `rollout-2026-12-10-${parentUuid}.jsonl`)
    const childFile = path.join(codexSessions, '2026', '12', '29', `rollout-2026-12-29-${childUuid}.jsonl`)

    const parentTurnLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-10T10:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 5500 },
          last_token_usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 5500 }
        }
      }
    })
    const childNewTurnLine = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-29T10:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 6000, cached_input_tokens: 1200, output_tokens: 700, reasoning_output_tokens: 0, total_tokens: 6700 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 200, reasoning_output_tokens: 0, total_tokens: 1200 }
        }
      }
    })

    fs.writeFileSync(
      parentFile,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-10T09:59:00Z', payload: { id: parentUuid, cwd: 'D:\\repo' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T09:59:01Z', payload: { model: 'gpt-5.3-codex' } }),
        parentTurnLine
      ].join('\n'),
      'utf8'
    )
    // Backdate parent rollout mtime to 19 days before now so 7d filter defers it on first pass
    const oldDate = new Date('2026-12-10T10:01:00Z')
    fs.utimesSync(parentFile, oldDate, oldDate)

    // Forked child replays parent's token_count snapshot with a fresh timestamp inside the 7d window + 1 new turn
    const replayedParentInChild = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-29T09:59:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 5500 },
          last_token_usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 500, reasoning_output_tokens: 0, total_tokens: 5500 }
        }
      }
    })
    fs.writeFileSync(
      childFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-29T09:58:00Z',
          payload: { id: childUuid, forked_from_id: parentUuid, cwd: 'D:\\repo' }
        }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-29T09:58:01Z', payload: { model: 'gpt-5.3-codex' } }),
        replayedParentInChild,
        childNewTurnLine
      ].join('\n'),
      'utf8'
    )
    const recentDate = new Date('2026-12-29T10:01:00Z')
    fs.utimesSync(childFile, recentDate, recentDate)

    const scanner = new LocalUsageScannerService({
      roots: {
        'agy-cli': path.join(tmp, 'missing-agy-cli'),
        'agy-desktop': path.join(tmp, 'missing-agy-desktop'),
        'codex-cli': codexSessions
      },
      now: () => Date.parse('2026-12-29T12:00:00Z')
    })

    const sevenDayFromTs = Date.parse('2026-12-22T00:00:00Z')
    const res7d = await scanner.scan({ fromTs: sevenDayFromTs, sources: ['codex-cli'] })
    expect(res7d.totals.turnCount).toBe(1)
    expect(res7d.totals.totalTokens).toBe(1200)

    const resAll = await scanner.scan({ sources: ['codex-cli'] })
    expect(resAll.totals.turnCount).toBe(2)
    expect(resAll.totals.totalTokens).toBe(6700)
  })
})
