import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageAnalyticsService } from '../src/core/analytics/UsageAnalyticsService'
import { PatchbayDatabase, SCHEMA_SQL } from '../src/core/db/Database'
import { PatchbayRepository } from '../src/core/db/repositories'
import { RemotePolicyGuard } from '../src/core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '../src/core/paths'
import { PatchbayCore } from '../src/core/services/PatchbayCore'
import {
  DiagnosticLogger,
  formatDiagnosticError,
  sanitizeDiagnosticDetails,
  sanitizeDiagnosticString
} from '../src/core/utils/DiagnosticLogger'

function collectSourceFiles(dir: string, exts: readonly string[]): string[] {
  const results: string[] = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (full.replace(/\\/g, '/').includes('src/core/adapters/codex/generated')) continue
      results.push(...collectSourceFiles(full, exts))
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full)
    }
  }
  return results
}

function explainQueryPlan(db: Database.Database, sql: string, params: unknown[] = []): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail?: string }>
  return rows.map((row) => row.detail ?? '').join(' | ')
}

function seedUsageDataset(db: PatchbayDatabase, count = 120): { fromTs: number; toTs: number } {
  const repo = new PatchbayRepository(db.db)
  const p1 = repo.createProject({
    name: 'Alpha',
    rootPath: path.join(os.tmpdir(), 'pb-idx-a'),
    vcsType: 'none'
  })
  const p2 = repo.createProject({
    name: 'Beta',
    rootPath: path.join(os.tmpdir(), 'pb-idx-b'),
    vcsType: 'none'
  })
  const s1 = repo.createSession({ projectId: p1.id, title: 'S1', engine: 'agy' })
  const s2 = repo.createSession({ projectId: p2.id, title: 'S2', engine: 'codex' })

  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0)
  const insert = db.db.prepare(
    `INSERT INTO usage_records (
       id, session_id, project_id, engine, model, turn_id,
       input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
       reasoning_tokens, total_tokens, context_used, context_window, duration_ms, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const tx = db.db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const isAgy = i % 2 === 0
      insert.run(
        `rec-${i}`,
        isAgy ? s1.id : s2.id,
        isAgy ? p1.id : p2.id,
        isAgy ? 'agy' : 'codex',
        isAgy ? 'gemini-2.5-pro' : 'gpt-5',
        `turn-${i}`,
        1000 + i,
        200 + (i % 50),
        300,
        50,
        40,
        1200 + i,
        2000,
        128000,
        500 + i,
        baseTs + i * 3_600_000
      )
    }
  })
  tx()

  return {
    fromTs: baseTs + 20 * 3_600_000,
    toTs: baseTs + 60 * 3_600_000
  }
}

describe('G5.2 SQLite usage_records index (M4)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('idempotently creates idx_usage_records_created_at when upgrading a legacy database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-g52-upgrade-'))
    tempDirs.push(dir)
    const paths = createPatchbayPaths(dir)
    paths.ensureBaseDirs()

    // Simulate pre-G5.2 database without idx_usage_records_created_at
    const legacySchemaSql = SCHEMA_SQL.replace(
      /CREATE INDEX IF NOT EXISTS idx_usage_records_created_at[^\n]*\n?/,
      ''
    )
    const rawLegacy = new Database(paths.dbPath)
    rawLegacy.exec(legacySchemaSql)
    rawLegacy
      .prepare(
        `INSERT INTO usage_records (
           id, session_id, project_id, engine, model, turn_id,
           input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
           reasoning_tokens, total_tokens, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('legacy-1', 's-legacy', 'p-legacy', 'codex', 'gpt-5', 't-1', 500, 100, 0, 0, 0, 600, 1_700_000_000_000)

    const beforeIndexes = (
      rawLegacy.prepare("PRAGMA index_list('usage_records')").all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(beforeIndexes).not.toContain('idx_usage_records_created_at')
    rawLegacy.close()

    // Open with PatchbayDatabase -> migrate() must add the index without data loss
    const upgraded = new PatchbayDatabase(paths, false)
    const afterIndexes = (
      upgraded.db.prepare("PRAGMA index_list('usage_records')").all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(afterIndexes).toContain('idx_usage_records_created_at')

    const row = upgraded.db
      .prepare('SELECT id, total_tokens FROM usage_records WHERE id = ?')
      .get('legacy-1') as { id: string; total_tokens: number } | undefined
    expect(row).toEqual({ id: 'legacy-1', total_tokens: 600 })
    upgraded.close()

    // Second open remains idempotent
    const reopened = new PatchbayDatabase(paths, false)
    const reopenedIndexes = (
      reopened.db.prepare("PRAGMA index_list('usage_records')").all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(reopenedIndexes).toContain('idx_usage_records_created_at')
    reopened.close()
  })

  it('hits idx_usage_records_created_at on UsageAnalyticsService global time-window queries and listUsageRecords', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-g52-plan-'))
    tempDirs.push(dir)
    const paths = createPatchbayPaths(dir)
    const db = new PatchbayDatabase(paths, true)
    try {
      const { fromTs, toTs } = seedUsageDataset(db, 120)

      const timeWindowQueries: Array<{ name: string; sql: string; params: unknown[] }> = [
        {
          name: 'totals',
          sql: `SELECT COUNT(*), SUM(u.total_tokens) FROM usage_records u WHERE u.created_at >= ? AND u.created_at <= ?`,
          params: [fromTs, toTs]
        },
        {
          name: 'byProject',
          sql: `SELECT u.project_id, SUM(u.total_tokens) AS total_tokens
                FROM usage_records u
                LEFT JOIN projects p ON p.id = u.project_id
                WHERE u.created_at >= ? AND u.created_at <= ?
                GROUP BY u.project_id
                ORDER BY total_tokens DESC, u.project_id ASC`,
          params: [fromTs, toTs]
        },
        {
          name: 'bySession',
          sql: `SELECT u.session_id, SUM(u.total_tokens) AS total_tokens, MAX(u.created_at) AS last_used_at
                FROM usage_records u
                LEFT JOIN sessions s ON s.id = u.session_id
                WHERE u.created_at >= ? AND u.created_at <= ?
                GROUP BY u.session_id
                ORDER BY total_tokens DESC, last_used_at DESC`,
          params: [fromTs, toTs]
        },
        {
          name: 'byEngineModel',
          sql: `SELECT u.engine, u.model, SUM(u.total_tokens) AS total_tokens
                FROM usage_records u
                WHERE u.created_at >= ? AND u.created_at <= ?
                GROUP BY u.engine, u.model`,
          params: [fromTs, toTs]
        },
        {
          name: 'trend',
          sql: `SELECT u.created_at, u.total_tokens
                FROM usage_records u
                WHERE u.created_at >= ? AND u.created_at <= ?
                ORDER BY u.created_at ASC`,
          params: [fromTs, toTs]
        },
        {
          name: 'paginatedRecords',
          sql: `SELECT u.*
                FROM usage_records u
                WHERE u.created_at >= ? AND u.created_at <= ?
                ORDER BY u.created_at DESC, u.id DESC
                LIMIT ? OFFSET ?`,
          params: [fromTs, toTs, 50, 0]
        },
        {
          name: 'exportReport',
          sql: `SELECT u.*, p.name AS project_name, s.title AS session_title
                FROM usage_records u
                LEFT JOIN projects p ON p.id = u.project_id
                LEFT JOIN sessions s ON s.id = u.session_id
                WHERE u.created_at >= ? AND u.created_at <= ?
                ORDER BY u.created_at DESC, u.id DESC`,
          params: [fromTs, toTs]
        },
        {
          name: 'listUsageRecordsGlobal',
          sql: `SELECT * FROM usage_records ORDER BY created_at DESC LIMIT 500`,
          params: []
        }
      ]

      for (const item of timeWindowQueries) {
        const plan = explainQueryPlan(db.db, item.sql, item.params)
        expect(plan, `Query plan for ${item.name} should use idx_usage_records_created_at`).toContain(
          'idx_usage_records_created_at'
        )
      }

      // Sanity-check real UsageAnalyticsService output on the same indexed dataset
      const analytics = new UsageAnalyticsService(db.db)
      const report = analytics.getReport({ fromTs, toTs, page: 1, pageSize: 20 })
      expect(report.totals.turnCount).toBe(41)
      expect(report.records).toHaveLength(20)
      expect(report.records[0]!.createdAt).toBe(toTs)
    } finally {
      db.close()
    }
  })
})

describe('G5.2 Throttled DiagnosticLogger & zero-credential redaction (L1)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throttles repeated debug entries and reports suppressedCount after window elapses', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-g52-diag-'))
    tempDirs.push(dir)
    let nowMs = 1_700_000_000_000

    const logger = new DiagnosticLogger({
      logsDir: dir,
      defaultThrottleWindowMs: 5_000,
      now: () => nowMs
    })

    expect(logger.debugThrottled('core.session-listener.error', { attempt: 1 })).toBe(true)
    nowMs += 1_000
    expect(logger.debugThrottled('core.session-listener.error', { attempt: 2 })).toBe(false)
    nowMs += 1_000
    expect(logger.debugThrottled('core.session-listener.error', { attempt: 3 })).toBe(false)
    nowMs += 3_500
    expect(logger.debugThrottled('core.session-listener.error', { attempt: 4 })).toBe(true)
    logger.dispose()

    const lines = fs
      .readFileSync(path.join(dir, 'main.log'), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('[DEBUG] [core.session-listener.error]')
    expect(lines[0]).toContain('"attempt":1')
    expect(lines[1]).toContain('"attempt":4')
    expect(lines[1]).toContain('"suppressedCount":2')
  })

  it('strictly redacts credentials, tokens, keys, and headers in details and Error messages', () => {
    const rawSecret =
      'Failed auth: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456 ' +
      'device=pb_dev_secretToken12345 key=sk-proj-1234567890abcdef ' +
      'gh=ghp_1234567890abcdef123456 ?token=superSecretQuery&api_key=myKey123'
    const sanitizedStr = sanitizeDiagnosticString(rawSecret, 500)
    expect(sanitizedStr).not.toContain('eyJhbGci')
    expect(sanitizedStr).not.toContain('pb_dev_secretToken12345')
    expect(sanitizedStr).not.toContain('sk-proj-1234567890abcdef')
    expect(sanitizedStr).not.toContain('ghp_1234567890abcdef123456')
    expect(sanitizedStr).not.toContain('superSecretQuery')
    expect(sanitizedStr).not.toContain('myKey123')

    const sanitizedDetails = sanitizeDiagnosticDetails({
      token: 'pb_dev_topsecret',
      authorization: 'Bearer abcdef1234567890',
      cookie: 'sid=xyz',
      password: 'hunter2',
      safeField: 'session-123',
      nested: {
        apiKey: 'AIzaSyA123456789012345678901234',
        note: 'ok'
      },
      err: new Error('token=mySecretToken999 failed')
    })
    const serialized = JSON.stringify(sanitizedDetails)
    expect(serialized).not.toContain('pb_dev_topsecret')
    expect(serialized).not.toContain('abcdef1234567890')
    expect(serialized).not.toContain('sid=xyz')
    expect(serialized).not.toContain('hunter2')
    expect(serialized).not.toContain('AIzaSyA123456789012345678901234')
    expect(serialized).not.toContain('mySecretToken999')
    expect(serialized).toContain('"safeField":"session-123"')

    const errSummary = formatDiagnosticError(new Error('Bearer secretValue123456'))
    expect(JSON.stringify(errSummary)).not.toContain('secretValue123456')
  })

  it('logs throttled redacted diagnostics on core listener throws and remote audit write failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-g52-core-diag-'))
    tempDirs.push(dir)
    const nowMs = 1_700_000_000_000
    const logger = new DiagnosticLogger({
      logsDir: dir,
      defaultThrottleWindowMs: 60_000,
      now: () => nowMs
    })

    const core = new PatchbayCore({
      dataRoot: dir,
      inMemoryDb: true,
      diagnosticLogger: logger,
      now: () => nowMs
    })

    try {
      let secondListenerCalled = 0
      core.subscribeSettingsChanged(() => {
        throw new Error('listener boom with pb_dev_leakme12345')
      })
      core.subscribeSettingsChanged(() => {
        secondListenerCalled += 1
      })

      core.updateSettings({ defaultEngine: 'codex' })
      core.updateSettings({ defaultEngine: 'agy' })
      expect(secondListenerCalled).toBe(2)

      // Force RemotePolicyGuard.writeAudit to hit an I/O failure by replacing remote-audit.jsonl with a directory
      const paths = createPatchbayPaths(dir)
      fs.mkdirSync(paths.remoteAuditLogPath, { recursive: true })
      const policy = new RemotePolicyGuard(paths, { diagnostics: logger })
      expect(() =>
        policy.writeAudit({
          event: 'rpc',
          method: 'getWorkspace',
          allowed: true
        })
      ).not.toThrow()

      const logContent = fs.readFileSync(logger.logPath, 'utf8')
      expect(logContent).toContain('[DEBUG] [core.settings-listener.error]')
      expect(logContent).toContain('[DEBUG] [remote.audit-write.error]')
      expect(logContent).not.toContain('pb_dev_leakme12345')
      // Throttled: settings listener failed twice inside 60s window -> logged once
      const listenerLines = logContent
        .trim()
        .split('\n')
        .filter((l) => l.includes('[core.settings-listener.error]'))
      expect(listenerLines).toHaveLength(1)
    } finally {
      await core.dispose()
      logger.dispose()
    }
  })
})

describe('G5.2 Code hygiene static guards & RemotePolicyGuard audit parser (L2)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces zero `as unknown as` in src/core and src/main (excluding codex/generated)', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const files = [
      ...collectSourceFiles(path.join(repoRoot, 'src/core'), ['.ts', '.tsx']),
      ...collectSourceFiles(path.join(repoRoot, 'src/main'), ['.ts', '.tsx'])
    ]
    const violations: string[] = []
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      if (/\bas\s+unknown\s+as\b/.test(content)) {
        violations.push(path.relative(repoRoot, file))
      }
    }
    expect(violations).toEqual([])
  })

  it('enforces zero index-based React keys (`key={index/idx/i}`) across src/renderer', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const files = collectSourceFiles(path.join(repoRoot, 'src/renderer'), ['.tsx'])
    const violations: string[] = []
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      if (/\bkey=\{(?:index|idx|i)\}/.test(content)) {
        violations.push(path.relative(repoRoot, file))
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps src/core free of any electron imports including DiagnosticLogger', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const files = collectSourceFiles(path.join(repoRoot, 'src/core'), ['.ts', '.tsx'])
    const violations: string[] = []
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      if (/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/.test(content)) {
        violations.push(path.relative(repoRoot, file))
      }
    }
    expect(violations).toEqual([])
  })

  it('parses valid RemoteAuditEntry JSONL lines and skips invalid records cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-g52-audit-'))
    tempDirs.push(dir)
    const paths = createPatchbayPaths(dir)
    paths.ensureBaseDirs()

    fs.writeFileSync(
      paths.remoteAuditLogPath,
      [
        JSON.stringify({ ts: 100, event: 'auth.ok', allowed: true, deviceKind: 'mobile-pwa' }),
        JSON.stringify({ ts: 200, event: 'unknown.event', allowed: true }),
        JSON.stringify({ ts: 'bad', event: 'rpc', allowed: true }),
        '{truncated-json',
        JSON.stringify({
          ts: 300,
          event: 'rpc',
          method: 'getWorkspace',
          level: 'L0',
          allowed: true,
          durationMs: 12
        })
      ].join('\n') + '\n',
      'utf8'
    )

    const guard = new RemotePolicyGuard(paths)
    const logs = guard.listAuditLogs(10)
    expect(logs).toHaveLength(2)
    expect(logs[0]).toMatchObject({ ts: 300, event: 'rpc', method: 'getWorkspace', durationMs: 12 })
    expect(logs[1]).toMatchObject({ ts: 100, event: 'auth.ok', deviceKind: 'mobile-pwa' })
  })

  it('creates idx_session_groups_project_sort and idx_sessions_group_archived and runs batch/reorder without nested N+1 selects', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-db-idx-batch-'))
    tempDirs.push(dir)
    const paths = createPatchbayPaths(dir)
    const db = new PatchbayDatabase(paths, true)
    try {
      const groupIndexes = (
        db.db.prepare("PRAGMA index_list('session_groups')").all() as Array<{ name: string }>
      ).map((r) => r.name)
      const sessionIndexes = (
        db.db.prepare("PRAGMA index_list('sessions')").all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(groupIndexes).toContain('idx_session_groups_project_sort')
      expect(sessionIndexes).toContain('idx_sessions_group_archived')

      expect(
        explainQueryPlan(
          db.db,
          'SELECT * FROM session_groups WHERE project_id = ? ORDER BY sort_order ASC',
          ['p1']
        )
      ).toContain('idx_session_groups_project_sort')
      expect(
        explainQueryPlan(
          db.db,
          'SELECT * FROM sessions WHERE group_id = ? AND archived_at IS NULL',
          ['g1']
        )
      ).toContain('idx_sessions_group_archived')

      const repo = new PatchbayRepository(db.db)
      const p1 = repo.createProject({ name: 'P1', rootPath: dir, vcsType: 'none' })
      const p2 = repo.createProject({ name: 'P2', rootPath: path.join(dir, 'other'), vcsType: 'none' })
      const g1 = repo.createSessionGroup({ projectId: p1.id, name: 'G1' })
      const g2 = repo.createSessionGroup({ projectId: p2.id, name: 'G2' })
      repo.updateSessionGroup(g1.id, { archivedAt: Date.now() })
      const s1 = repo.createSession({ projectId: p1.id, engine: 'agy', title: 'S1' })
      const s2 = repo.createSession({ projectId: p1.id, engine: 'codex', title: 'S2' })

      // Cross-project move-group ignored, archived group unarchived when active session moves in
      repo.batchSessions({ sessionIds: [s1.id, s2.id], action: 'move-group', groupId: g2.id })
      expect(repo.getSession(s1.id)?.groupId).toBeNull()

      repo.batchSessions({ sessionIds: [s1.id, s2.id], action: 'move-group', groupId: g1.id })
      expect(repo.getSession(s1.id)?.groupId).toBe(g1.id)
      expect(repo.getSessionGroup(g1.id)?.archivedAt).toBeNull()

      repo.batchSessions({ sessionIds: [s1.id, s2.id], action: 'add-tag', tag: 'bug' })
      repo.batchSessions({ sessionIds: [s1.id], action: 'archive' })
      expect(repo.getSession(s1.id)?.archivedAt).not.toBeNull()
      expect(repo.getSession(s1.id)?.pinned).toBe(false)
      expect(repo.getSession(s1.id)?.tags).toEqual(['bug'])

      repo.batchSessions({ sessionIds: [s1.id], action: 'unarchive' })
      expect(repo.getSession(s1.id)?.archivedAt).toBeNull()

      repo.reorderSessions([
        { id: s1.id, groupId: g1.id, sortOrder: 10 },
        { id: s2.id, groupId: g2.id, sortOrder: 20 }
      ])
      expect(repo.getSession(s1.id)?.sortOrder).toBe(10)
      expect(repo.getSession(s2.id)?.groupId).toBe(g1.id)

      repo.batchSessions({ sessionIds: [s2.id], action: 'delete' })
      expect(repo.getSession(s2.id)).toBeNull()
    } finally {
      db.close()
    }
  })

  it('creates and uses paired_devices(token_prefix), sessions(project_id, sort_order, created_at DESC), diff_baselines(session_id, updated_at DESC), and usage_records(engine) indexes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-audit-idx-'))
    tempDirs.push(dir)
    const paths = createPatchbayPaths(dir)

    // Simulate legacy DB lacking the 4 newly added indexes before upgrade via PatchbayDatabase
    const legacySql = SCHEMA_SQL
      .replace(/CREATE INDEX IF NOT EXISTS idx_paired_devices_token_prefix[^\n]*\n?/, '')
      .replace(/CREATE INDEX IF NOT EXISTS idx_sessions_project_sort_created[^\n]*\n?/, '')
      .replace(/CREATE INDEX IF NOT EXISTS idx_diff_baselines_session_updated[^\n]*\n?/, '')
      .replace(/CREATE INDEX IF NOT EXISTS idx_usage_records_engine[^\n]*\n?/, '')
    const rawLegacy = new Database(paths.dbPath)
    rawLegacy.exec(legacySql)
    rawLegacy.close()

    const db = new PatchbayDatabase(paths, false)
    try {
      expect(
        explainQueryPlan(db.db, 'SELECT * FROM paired_devices WHERE token_prefix = ?', ['pb_dev_abc'])
      ).toContain('idx_paired_devices_token_prefix')
      expect(
        explainQueryPlan(
          db.db,
          'SELECT * FROM sessions WHERE project_id = ? ORDER BY sort_order ASC, created_at DESC',
          ['p1']
        )
      ).toContain('idx_sessions_project_sort_created')
      expect(
        explainQueryPlan(
          db.db,
          'SELECT * FROM diff_baselines WHERE session_id = ? ORDER BY updated_at DESC',
          ['s1']
        )
      ).toContain('idx_diff_baselines_session_updated')
      expect(
        explainQueryPlan(db.db, "SELECT * FROM usage_records WHERE engine = 'agy'")
      ).toContain('idx_usage_records_engine')

      // Batched diff_baselines delete works atomically via deleteDiffBaselines
      const repo = new PatchbayRepository(db.db)
      const proj = repo.createProject({ name: 'BatchIdx', rootPath: path.join(dir, 'repo'), vcsType: 'none' })
      const sess = repo.createSession({ projectId: proj.id, engine: 'agy', title: 'S1' })
      repo.upsertDiffBaseline({
        sessionId: sess.id,
        relPath: 'a.ts',
        baselineBlobPath: null,
        status: 'added',
        updatedAt: 100
      })
      repo.upsertDiffBaseline({
        sessionId: sess.id,
        relPath: 'b.ts',
        baselineBlobPath: null,
        status: 'modified',
        updatedAt: 200
      })
      repo.deleteDiffBaselines(sess.id, ['a.ts'])
      expect(repo.listDiffBaselines(sess.id).map((r) => r.relPath)).toEqual(['b.ts'])
    } finally {
      db.close()
    }
  })
})
