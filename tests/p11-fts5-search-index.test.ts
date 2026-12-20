import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import {
  buildFts5TrigramMatchExpr,
  escapeFts5TrigramToken,
  escapeSqlLikePattern,
  SessionFtsIndexService
} from '@core/search/SessionFtsIndexService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { SessionSearchService } from '@core/services/SessionSearchService'
import { DiagnosticLogger } from '@core/utils/DiagnosticLogger'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { ChatMessage } from '@shared/types'

const tempDirs: string[] = []
const dbs: PatchbayDatabase[] = []
const searchServices: SessionSearchService[] = []
const ftsServices: SessionFtsIndexService[] = []
const loggers: DiagnosticLogger[] = []

function makeTempDir(prefix = 'pb-p11-fts-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMessage(
  partial: Partial<ChatMessage> & { id: string; content: string }
): ChatMessage {
  return {
    id: partial.id,
    sessionId: partial.sessionId ?? 'test-session',
    role: partial.role ?? 'assistant',
    content: partial.content,
    createdAt: partial.createdAt ?? Date.now(),
    ...(partial.thinking ? { thinking: partial.thinking } : {}),
    ...(partial.toolCalls ? { toolCalls: partial.toolCalls } : {}),
    ...(partial.steps ? { steps: partial.steps } : {}),
    ...(partial.stepsExplanation ? { stepsExplanation: partial.stepsExplanation } : {}),
    ...(partial.warnings ? { warnings: partial.warnings } : {}),
    ...(partial.checkpoint ? { checkpoint: partial.checkpoint } : {})
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 4_000,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

afterEach(() => {
  vi.restoreAllMocks()
  while (searchServices.length > 0) {
    try {
      searchServices.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (ftsServices.length > 0) {
    try {
      ftsServices.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (loggers.length > 0) {
    try {
      loggers.pop()!.dispose()
    } catch {
      // ignore
    }
  }
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        break
      } catch {
        // retry transient Windows handle release
      }
    }
  }
})

describe('P11.1 FTS5 Persistent Search Index Core', () => {
  it('escapes FTS5 trigram tokens and LIKE patterns safely without syntax injection', () => {
    expect(escapeFts5TrigramToken('NEAR/3')).toBe('"NEAR/3"')
    expect(escapeFts5TrigramToken('a"b')).toBe('"a""b"')
    expect(escapeFts5TrigramToken('abc\0def')).toBe('"abcdef"')
    expect(
      buildFts5TrigramMatchExpr([
        { text: '全文检', lower: '全文检', exactPhrase: false },
        { text: 'AI', lower: 'ai', exactPhrase: false },
        { text: 'Database.ts', lower: 'database.ts', exactPhrase: false }
      ])
    ).toBe('"全文检" "database.ts"')
    expect(
      buildFts5TrigramMatchExpr([{ text: '全文', lower: '全文', exactPhrase: false }])
    ).toBeNull()
    expect(escapeSqlLikePattern('100%_a\\b')).toBe('100\\%\\_a\\\\b')
  })

  it('stores FTS5 index strictly in isolated search-index.db without modifying patchbay.db schema', async () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    expect(paths.searchIndexDbPath).toBe(path.join(dataRoot, 'search-index.db'))

    const db = new PatchbayDatabase(paths, false)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const proj = repo.createProject({
      name: 'IsoProj',
      rootPath: path.join(dataRoot, 'repo'),
      vcsType: 'none'
    })
    const sess = repo.createSession({ projectId: proj.id, title: 'Iso Session', engine: 'agy' })
    const store = new SessionMessageStore(paths)
    store.saveMessages(sess.id, [
      makeMessage({ id: 'm1', role: 'user', content: 'Patchbay isolated FTS5 verification 持久化全文检索' })
    ])

    // Snapshot main patchbay.db table list before FTS5 operations
    const mainTablesBefore = (
      db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)

    const fts = new SessionFtsIndexService(paths, repo)
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    const rebuild = await search.rebuildIndexAsync()
    expect(rebuild.ok).toBe(true)
    expect(rebuild.indexedSessions).toBe(1)
    expect(rebuild.indexedMessages).toBe(1)
    expect(fs.existsSync(paths.searchIndexDbPath)).toBe(true)

    const status = search.getIndexStatus()
    expect(status.state).toBe('ready')
    expect(status.engine).toBe('fts5')
    expect(status.fts5Available).toBe(true)
    expect(status.sqliteVersion).toBeTruthy()
    expect(status.indexedSessions).toBe(1)
    expect(status.indexedMessages).toBe(1)
    expect(status.dbSizeBytes).toBeGreaterThan(0)
    expect(status.lastReconcileAt).toBeGreaterThan(0)

    const health = search.checkIndexHealth()
    expect(health.ok).toBe(true)
    expect(health.quickCheckOk).toBe(true)
    expect(health.ftsIntegrityOk).toBe(true)

    // Verify patchbay.db has zero FTS5 tables
    const mainTablesAfter = (
      db.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(mainTablesAfter).toEqual(mainTablesBefore)
    expect(mainTablesAfter.some((name) => name.includes('session_search') || name.includes('fts_index'))).toBe(false)
  })

  it('matches English/substrings, >=3-char Chinese, 1-2-char short queries, mixed AND, exact phrases, special symbols & parity with memory search', async () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)

    const projA = repo.createProject({ name: 'Alpha', rootPath: path.join(dataRoot, 'a'), vcsType: 'none' })
    const projB = repo.createProject({ name: 'Beta', rootPath: path.join(dataRoot, 'b'), vcsType: 'none' })

    const s1 = repo.createSession({ projectId: projA.id, title: 'SQLite 全文检索', engine: 'agy' })
    const s2 = repo.createSession({ projectId: projB.id, title: 'Database Refactor', engine: 'codex' })
    const s3 = repo.createSession({ projectId: projA.id, title: 'Archived', engine: 'agy' })
    repo.updateSession(s3.id, { archivedAt: Date.now() - 5000 })
    const side = repo.createSession({ projectId: projA.id, title: 'Side Chat', engine: 'agy' })
    repo.updateSession(side.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })
    const corrupt = repo.createSession({ projectId: projA.id, title: 'Corrupt', engine: 'codex' })

    // Deterministic recency order: s1 newest, then s2, then s3, then side
    db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_005_000, s1.id)
    db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_004_000, s2.id)
    db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_003_000, s3.id)
    db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_002_000, side.id)
    db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_001_000, corrupt.id)

    const fakeDataUri = `data:image/png;base64,${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(20)}`
    store.saveMessages(s1.id, [
      makeMessage({
        id: 'm1',
        role: 'user',
        content: `Patchbay 持久化全文检索支持 SQLite FTS5 trigram 与 AI 短词，附预览 ${fakeDataUri}`,
        thinking: 'Checking NEAR/3 NOT OR content:foo foo-bar ^baz 100%_match path\\file'
      }),
      makeMessage({
        id: 'm2',
        role: 'assistant',
        content: '已在 Database.ts 完成增量同步与全文检索验证。',
        steps: [{ title: '验证 café 与 Élite 大小写', status: 'done' }]
      })
    ])
    store.saveMessages(s2.id, [
      makeMessage({
        id: 'm3',
        role: 'assistant',
        content: 'SQLite engine handles fts5 tokens cleanly in Database.ts',
        toolCalls: [
          {
            callId: 'tc1',
            name: 'run_vitest',
            argsPreview: 'tests/p11-fts5-search-index.test.ts',
            outputPreview: 'ALL PASS',
            status: 'done'
          }
        ]
      })
    ])
    store.saveMessages(s3.id, [
      makeMessage({
        id: 'm4',
        role: 'assistant',
        content: '归档会话中的全文检索笔记 SQLite FTS5'
      })
    ])
    store.saveMessages(side.id, [
      makeMessage({
        id: 'm5',
        role: 'assistant',
        content: '侧聊里的全文检索私密草稿'
      })
    ])
    paths.ensureSessionDirs(corrupt.id)
    fs.writeFileSync(paths.sessionMessagesPath(corrupt.id), '{broken-json', 'utf8')

    const fts = new SessionFtsIndexService(paths, repo)
    ftsServices.push(fts)
    const ftsSearch = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(ftsSearch)
    const memSearch = new SessionSearchService(paths, repo)
    searchServices.push(memSearch)

    await ftsSearch.rebuildIndexAsync()

    // 1. English substring & case-insensitive (trigram)
    const subRes = ftsSearch.search({ query: 'tchb' })
    expect(subRes.searchEngine).toBe('fts5')
    expect(subRes.indexState).toBe('ready')
    expect(subRes.hits.map((h) => h.messageId)).toEqual(['m1'])
    expect(subRes.hits[0]?.snippet).toContain('[image]')
    expect(subRes.hits[0]?.snippet).not.toContain('QUJDREVGR0hJ')
    expect(subRes.skippedCorruptSessions).toBe(1)

    // 2. >= 3 char Chinese substring via FTS5 trigram
    const zh3Res = ftsSearch.search({ query: '全文检' })
    expect(zh3Res.searchEngine).toBe('fts5')
    expect(zh3Res.hits.map((h) => h.messageId)).toEqual(['m2', 'm1', 'm4'])

    // 3. 1-2 char Chinese & English short queries via hybrid parameterized LIKE
    const zh2Res = ftsSearch.search({ query: '全文' })
    expect(zh2Res.searchEngine).toBe('fts5-hybrid')
    expect(zh2Res.hits.map((h) => h.messageId)).toEqual(['m2', 'm1', 'm4'])

    const zh1Res = ftsSearch.search({ query: '档' })
    expect(zh1Res.searchEngine).toBe('fts5-hybrid')
    expect(zh1Res.hits.map((h) => h.messageId)).toEqual(['m4'])

    const en2Res = ftsSearch.search({ query: 'AI' })
    expect(en2Res.searchEngine).toBe('fts5-hybrid')
    expect(en2Res.hits.map((h) => h.messageId)).toEqual(['m1'])

    // Non-ASCII accented 1-char case-insensitive match
    const accentRes = ftsSearch.search({ query: 'é' })
    expect(accentRes.searchEngine).toBe('fts5-hybrid')
    expect(accentRes.hits.map((h) => h.messageId)).toEqual(['m2'])
    expect(accentRes.hits[0]?.matchedField).toBe('steps')

    // 4. Hybrid long + short AND query
    const hybridRes = ftsSearch.search({ query: '全文检 AI' })
    expect(hybridRes.searchEngine).toBe('fts5-hybrid')
    expect(hybridRes.hits.map((h) => h.messageId)).toEqual(['m1'])

    // 5. Exact phrase ("sqlite fts5") must NOT match s2 where words are separated
    const phraseRes = ftsSearch.search({ query: '"sqlite fts5"' })
    expect(phraseRes.searchEngine).toBe('fts5')
    expect(phraseRes.hits.map((h) => h.messageId)).toEqual(['m1', 'm4'])

    // 6. Multi-term AND across Chinese + filename
    const multiRes = ftsSearch.search({ query: '"全文检" "database.ts"' })
    expect(multiRes.hits.map((h) => h.messageId)).toEqual(['m2'])

    // 7. Special FTS5 & LIKE metacharacters must never throw syntax errors
    for (const trickyQuery of [
      'NEAR/3',
      'NOT OR',
      'content:foo',
      'foo-bar',
      '^baz',
      '100%_match',
      'path\\file',
      '*** --- ::: ((()))'
    ]) {
      const ftsR = ftsSearch.search({ query: trickyQuery })
      const memR = memSearch.search({ query: trickyQuery })
      expect(ftsR.hits.map((h) => ({ id: h.messageId, field: h.matchedField }))).toEqual(
        memR.hits.map((h) => ({ id: h.messageId, field: h.matchedField }))
      )
    }

    // 8. Parity check across filters, includeSideChats, includeArchived, async search & truncation
    const parityQueries = [
      { query: '全文检', includeArchived: false },
      { query: '全文检', includeSideChats: true },
      { query: 'database.ts', engine: 'codex' as const },
      { query: 'p11-fts5-search-index.test.ts' },
      { query: '全文', limit: 2 }
    ]
    for (const q of parityQueries) {
      const syncFts = ftsSearch.search(q)
      const asyncFts = await ftsSearch.searchAsync(q)
      const syncMem = memSearch.search(q)
      expect(syncFts.hits).toEqual(syncMem.hits)
      expect(syncFts.truncated).toBe(syncMem.truncated)
      expect(syncFts.totalMatches).toBe(syncMem.totalMatches)
      expect(asyncFts.hits).toEqual(syncMem.hits)
      expect(asyncFts.truncated).toBe(syncMem.truncated)
    }
  })

  it('syncs SessionMessageStore writes immediately on search and debounces background persistence without triggering on feedback', async () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)

    const proj = repo.createProject({ name: 'SyncProj', rootPath: path.join(dataRoot, 's'), vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, title: 'Live Sync', engine: 'agy' })

    const fts = new SessionFtsIndexService(paths, repo, { dirtyDebounceMs: 40 })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    const writeHook = vi.fn((sessionId: string) => {
      search.markSessionDirty(sessionId)
    })
    const store = new SessionMessageStore(paths, { onMessagesWritten: writeHook })

    // 1. saveMessages -> immediate search before debounce fires
    store.saveMessages(sess.id, [
      makeMessage({ id: 'w1', role: 'user', content: 'first-sync-needle-alpha' })
    ])
    expect(writeHook).toHaveBeenCalledTimes(1)
    expect(search.search({ query: 'first-sync-needle-alpha' }).hits.map((h) => h.messageId)).toEqual(['w1'])

    // 2. appendMessage -> immediate search
    store.appendMessage(
      sess.id,
      makeMessage({ id: 'w2', role: 'assistant', content: 'second-append-needle-beta' })
    )
    expect(writeHook).toHaveBeenCalledTimes(2)
    expect(search.search({ query: 'second-append-needle-beta' }).hits.map((h) => h.messageId)).toEqual(['w2'])

    // 3. saveMessagesAsync & appendMessageAsync -> debounced flush persists to search-index.db
    await store.saveMessagesAsync(sess.id, [
      makeMessage({ id: 'w3', role: 'user', content: 'async-save-needle-gamma' })
    ])
    await store.appendMessageAsync(
      sess.id,
      makeMessage({ id: 'w4', role: 'assistant', content: 'async-append-needle-delta' })
    )
    expect(writeHook).toHaveBeenCalledTimes(4)

    await waitForCondition(() => search.getIndexStatus().pendingDirtySessions === 0)
    expect((await search.searchAsync({ query: 'async-append-needle-delta' })).hits.map((h) => h.messageId)).toEqual(['w4'])
    expect(search.search({ query: 'first-sync-needle-alpha' }).hits).toHaveLength(0)

    // 4. updateMessageFeedback must NOT trigger onMessagesWritten
    store.updateMessageFeedback(sess.id, 'w4', 'up')
    expect(writeHook).toHaveBeenCalledTimes(4)

    // 5. Reopen a brand-new SessionFtsIndexService instance on the same search-index.db -> persisted hits work immediately
    search.dispose()
    const fts2 = new SessionFtsIndexService(paths, repo)
    ftsServices.push(fts2)
    const search2 = new SessionSearchService(paths, repo, { ftsIndex: fts2 })
    searchServices.push(search2)
    const persistedRes = search2.search({ query: 'async-save-needle-gamma' })
    expect(persistedRes.searchEngine).toBe('fts5')
    expect(persistedRes.hits.map((h) => h.messageId)).toEqual(['w3'])
  })

  it('removes deleted sessions, purges orphans on backup restore reset, and seamlessly merges unindexed sessions during chunked background reconcile', async () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'ChunkProj', rootPath: path.join(dataRoot, 'c'), vcsType: 'none' })
    const sessions = []
    for (let i = 0; i < 8; i++) {
      const s = repo.createSession({ projectId: proj.id, title: `Chunk ${i}`, engine: 'codex' })
      db.db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(1_700_000_000_000 + i * 1000, s.id)
      store.saveMessages(s.id, [
        makeMessage({ id: `cm-${i}`, role: 'assistant', content: `chunk-shared-token item-${i}` })
      ])
      sessions.push(s)
    }

    // Small syncFlushLimit forces cold unindexed streaming merge until background reconcile finishes
    let busy = true
    const fts = new SessionFtsIndexService(paths, repo, {
      syncFlushLimit: 2,
      reconcileInitialDelayMs: 10,
      reconcileBatchSize: 3,
      reconcileYieldMs: 5,
      isBusy: () => busy
    })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    // Search before background reconcile completes: must return all 8 hits in strict recency order
    const partialRes = search.search({ query: 'chunk-shared-token', limit: 20 })
    expect(partialRes.hits.map((h) => h.messageId)).toEqual([
      'cm-7',
      'cm-6',
      'cm-5',
      'cm-4',
      'cm-3',
      'cm-2',
      'cm-1',
      'cm-0'
    ])
    expect(partialRes.searchEngine).toBe('fts5-hybrid')

    // Trigger background reconcile while busy, then release busy flag
    search.scheduleBackgroundReconcile(10)
    await new Promise((r) => setTimeout(r, 30))
    busy = false
    await waitForCondition(() => search.getIndexStatus().indexedSessions === 8 && !search.getIndexStatus().rebuilding)

    const hotRes = search.search({ query: 'chunk-shared-token', limit: 20 })
    expect(hotRes.searchEngine).toBe('fts5')
    expect(hotRes.hits).toHaveLength(8)

    // Delete one session -> invalidateSession must purge it from FTS5 immediately
    const removed = sessions[3]!
    repo.deleteSession(removed.id)
    search.invalidateSession(removed.id)
    const afterDelete = search.search({ query: 'item-3' })
    expect(afterDelete.hits).toHaveLength(0)

    // Simulate backup restore reset (clears index + purges orphan sessions on rebuild)
    const removedOrphan = sessions[2]!
    repo.deleteSession(removedOrphan.id)
    search.resetPersistentIndexForReconcile(false)
    expect(search.getIndexStatus().indexedSessions).toBe(0)
    const rebuilt = await search.rebuildIndexAsync()
    expect(rebuilt.ok).toBe(true)
    expect(rebuilt.indexedSessions).toBe(6)
    expect(search.search({ query: 'item-2' }).hits).toHaveLength(0)
    expect(search.search({ query: 'item-7' }).hits.map((h) => h.messageId)).toEqual(['cm-7'])
  })

  it('auto-recovers from corrupted search-index.db or schema mismatch with zero-error memory fallback and circuit breaker', async () => {
    const dataRoot = makeTempDir()
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    const mainDb = new PatchbayDatabase(paths, false)
    dbs.push(mainDb)
    const repo = new PatchbayRepository(mainDb.db)
    const store = new SessionMessageStore(paths)
    const logger = new DiagnosticLogger({ logsDir: paths.logsDir })
    loggers.push(logger)

    const proj = repo.createProject({ name: 'CorruptProj', rootPath: path.join(dataRoot, 'r'), vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, title: 'Resilient Session', engine: 'agy' })
    store.saveMessages(sess.id, [
      makeMessage({ id: 'res-1', role: 'user', content: 'resilient-fts5-phoenix-marker 灾备自愈' })
    ])

    const mainDbBefore = fs.readFileSync(paths.dbPath)

    // 1. Corrupt search-index.db on disk before opening
    fs.writeFileSync(paths.searchIndexDbPath, 'THIS IS NOT A VALID SQLITE FILE !!! CORRUPTED', 'utf8')

    const fts = new SessionFtsIndexService(paths, repo, {
      diagnostics: logger,
      maxCorruptRecoveries: 2,
      reconcileYieldMs: 0
    })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    // First query must NOT throw and must transparently fall back to memory search
    const fallbackRes = search.search({ query: 'resilient-fts5-phoenix-marker' })
    expect(fallbackRes.hits.map((h) => h.messageId)).toEqual(['res-1'])
    expect(fallbackRes.searchEngine).toBe('memory-fallback')
    expect(fallbackRes.indexState).toBe('degraded-memory')

    // Diagnostic log must record corrupt fallback warning
    const logContent = fs.readFileSync(logger.logPath, 'utf8')
    expect(logContent).toContain('search.fts5.corrupt-fallback')

    // Wait for scheduled self-heal rebuild to finish -> FTS5 recovers automatically!
    await waitForCondition(
      () => search.getIndexStatus().state === 'ready' && search.getIndexStatus().indexedSessions === 1
    )
    const recoveredRes = search.search({ query: '灾备自愈' })
    expect(recoveredRes.searchEngine).toBe('fts5')
    expect(recoveredRes.indexState).toBe('ready')
    expect(recoveredRes.hits.map((h) => h.messageId)).toEqual(['res-1'])
    expect(search.getIndexStatus().corruptRecoveryCount).toBeGreaterThanOrEqual(1)

    // 2. Schema version mismatch triggers clean auto-rebuild
    search.dispose()
    const rawIdxDb = new Database(paths.searchIndexDbPath)
    rawIdxDb.prepare("UPDATE fts_index_state SET value = '999' WHERE key = 'schema_version'").run()
    rawIdxDb.close()

    const ftsMismatch = new SessionFtsIndexService(paths, repo, {
      diagnostics: logger,
      maxCorruptRecoveries: 2,
      reconcileYieldMs: 0
    })
    ftsServices.push(ftsMismatch)
    const searchMismatch = new SessionSearchService(paths, repo, { ftsIndex: ftsMismatch })
    searchServices.push(searchMismatch)

    const mismatchFallback = searchMismatch.search({ query: '灾备自愈' })
    expect(mismatchFallback.hits.map((h) => h.messageId)).toEqual(['res-1'])
    expect(mismatchFallback.searchEngine).toBe('memory-fallback')
    await waitForCondition(() => searchMismatch.getIndexStatus().state === 'ready')
    expect(searchMismatch.search({ query: '灾备自愈' }).searchEngine).toBe('fts5')
    searchMismatch.dispose()

    // 3. Unrecoverable target (path occupied by a directory) hits circuit breaker without infinite loop
    const blockedDbPath = path.join(dataRoot, 'blocked-index-dir')
    fs.mkdirSync(blockedDbPath, { recursive: true })
    const ftsBlocked = new SessionFtsIndexService(paths, repo, {
      dbPath: blockedDbPath,
      diagnostics: logger,
      maxCorruptRecoveries: 2,
      reconcileYieldMs: 0
    })
    ftsServices.push(ftsBlocked)
    const searchBlocked = new SessionSearchService(paths, repo, { ftsIndex: ftsBlocked })
    searchServices.push(searchBlocked)

    const degraded1 = searchBlocked.search({ query: 'resilient-fts5-phoenix-marker' })
    expect(degraded1.hits.map((h) => h.messageId)).toEqual(['res-1'])
    expect(degraded1.searchEngine).toBe('memory-fallback')
    expect(degraded1.indexState).toBe('degraded-memory')
    await ftsBlocked.waitForIdle()
    await new Promise((r) => setTimeout(r, 40))

    // Subsequent queries stay degraded-memory without throwing or spinning
    const degraded2 = await searchBlocked.searchAsync({ query: '灾备自愈' })
    expect(degraded2.hits.map((h) => h.messageId)).toEqual(['res-1'])
    expect(degraded2.searchEngine).toBe('memory-fallback')
    expect(searchBlocked.getIndexStatus().state).toBe('degraded-memory')
    expect(searchBlocked.getIndexStatus().degradedReason).toBeTruthy()
    expect(searchBlocked.getIndexStatus().corruptRecoveryCount).toBeLessThanOrEqual(2)

    // Clearing the obstacle and invoking manual rebuildIndexAsync() resets circuit breaker & restores ready
    fs.rmSync(blockedDbPath, { recursive: true, force: true })
    const manualRebuild = await searchBlocked.rebuildIndexAsync()
    expect(manualRebuild.ok).toBe(true)
    expect(manualRebuild.status.state).toBe('ready')
    expect(searchBlocked.search({ query: '灾备自愈' }).searchEngine).toBe('fts5')

    // Main patchbay.db must remain completely untouched throughout all recovery cycles
    const mainDbAfter = fs.readFileSync(paths.dbPath)
    expect(Buffer.compare(mainDbBefore, mainDbAfter)).toBe(0)
  })

  it('P1-3: preserves dirty marks added mid-read, deduplicates concurrent flushDirtySessionsAsync, and prevents stale reconcile from overlapping rebuildIndexAsync', async () => {
    const dataRoot = makeTempDir('pb-p11-p13-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, true)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'RaceProj', rootPath: path.join(dataRoot, 'race'), vcsType: 'none' })
    const s1 = repo.createSession({ projectId: proj.id, title: 'Race Session 1', engine: 'agy' })

    store.saveMessages(s1.id, [
      makeMessage({ id: 'v1', role: 'user', content: 'version-one-initial-needle' })
    ])

    const fts = new SessionFtsIndexService(paths, repo, {
      dirtyDebounceMs: 10_000,
      reconcileYieldMs: 0
    })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    // 1. Lost dirty mark regression + single-flight flushDirtySessionsAsync
    const realReadFile = fs.promises.readFile.bind(fs.promises)
    let releaseFirstRead!: () => void
    let firstReadStarted!: () => void
    const firstReadEntered = new Promise<void>((resolve) => {
      firstReadStarted = resolve
    })
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve
    })
    let s1ReadCalls = 0
    const s1MsgPath = path.resolve(paths.sessionMessagesPath(s1.id))

    const readSpy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      const target = path.resolve(String(p))
      if (target === s1MsgPath) {
        s1ReadCalls += 1
        if (s1ReadCalls === 1) {
          const v1Buf = await realReadFile(p, ...(rest as []))
          firstReadStarted()
          await firstReadGate
          return v1Buf
        }
      }
      return realReadFile(p, ...(rest as []))
    })

    fts.markSessionDirty(s1.id)
    const flushP1 = fts.flushDirtySessionsAsync()
    const flushP2 = fts.flushDirtySessionsAsync()
    expect(flushP2).toBe(flushP1) // single-flight promise reuse

    await firstReadEntered
    // While V1 read is in-flight, write V2 and mark s1 dirty again!
    store.saveMessages(s1.id, [
      makeMessage({ id: 'v2', role: 'user', content: 'version-two-updated-needle' })
    ])
    fts.markSessionDirty(s1.id)
    releaseFirstRead()

    await flushP1
    expect(fts.getStatus().pendingDirtySessions).toBe(0)
    expect(s1ReadCalls).toBe(2)

    const v2Res = search.search({ query: 'version-two-updated-needle' })
    expect(v2Res.searchEngine).toBe('fts5')
    expect(v2Res.hits.map((h) => h.messageId)).toEqual(['v2'])
    expect(search.search({ query: 'version-one-initial-needle' }).hits).toHaveLength(0)

    readSpy.mockRestore()

    // 2. Concurrent rebuildIndexAsync preempts an in-flight background reconcile without stale overwrite
    const s2 = repo.createSession({ projectId: proj.id, title: 'Race Session 2', engine: 'codex' })
    store.saveMessages(s2.id, [
      makeMessage({ id: 's2-v1', role: 'user', content: 'session-two-initial-needle' })
    ])
    let releaseBgRead!: () => void
    let bgReadStarted!: () => void
    const bgReadEntered = new Promise<void>((resolve) => {
      bgReadStarted = resolve
    })
    const bgReadGate = new Promise<void>((resolve) => {
      releaseBgRead = resolve
    })
    let pausedOnce = false
    const s2MsgPath = path.resolve(paths.sessionMessagesPath(s2.id))

    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      const target = path.resolve(String(p))
      if (!pausedOnce && target === s2MsgPath) {
        pausedOnce = true
        const staleBuf = await realReadFile(p, ...(rest as []))
        bgReadStarted()
        await bgReadGate
        return staleBuf
      }
      return realReadFile(p, ...(rest as []))
    })

    // Start background reconcile (forceFull: false) and pause it while reading stale s2 V1
    fts.scheduleBackgroundReconcile(0)
    await bgReadEntered

    // Update s2 to V2 and fire manual rebuildIndexAsync() concurrently
    store.saveMessages(s2.id, [
      makeMessage({ id: 's2-v2', role: 'assistant', content: 'session-two-preempted-v2-needle' })
    ])
    const rebuildPromise = fts.rebuildIndexAsync()
    // Release old background reconcile after rebuildIndexAsync has incremented generation and begun awaiting
    await new Promise((r) => setTimeout(r, 15))
    releaseBgRead()

    const rebuildRes = await rebuildPromise
    expect(rebuildRes.ok).toBe(true)
    expect(rebuildRes.indexedSessions).toBe(2)

    const postPreemptRes = search.search({ query: 'session-two-preempted-v2-needle' })
    expect(postPreemptRes.searchEngine).toBe('fts5')
    expect(postPreemptRes.hits.map((h) => h.messageId)).toEqual(['s2-v2'])
    expect(search.search({ query: 'session-two-initial-needle' }).hits).toHaveLength(0)

    // 3. Stale in-flight indexSessionAsync cannot overwrite a newer completed flush or resurrect deleteSession
    vi.restoreAllMocks()
    let releaseStaleRead!: () => void
    let staleReadStarted!: () => void
    const staleReadEntered = new Promise<void>((resolve) => {
      staleReadStarted = resolve
    })
    const staleReadGate = new Promise<void>((resolve) => {
      releaseStaleRead = resolve
    })
    let interceptedStale = false

    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      const target = path.resolve(String(p))
      if (!interceptedStale && target === s2MsgPath) {
        interceptedStale = true
        const oldBuf = await realReadFile(p, ...(rest as []))
        staleReadStarted()
        await staleReadGate
        return oldBuf
      }
      return realReadFile(p, ...(rest as []))
    })

    const staleIndexPromise = fts.indexSessionAsync(s2.id, true)
    await staleReadEntered

    // While stale read holds V2, write V3 and complete a full flush (clearing dirty mark)
    store.saveMessages(s2.id, [
      makeMessage({ id: 's2-v3', role: 'assistant', content: 'session-two-superseding-v3-needle' })
    ])
    fts.markSessionDirty(s2.id)
    await fts.flushDirtySessionsAsync()
    expect(fts.getStatus().pendingDirtySessions).toBe(0)

    // Now release the stale read; it must report superseded and preserve V3
    releaseStaleRead()
    const staleOutcome = await staleIndexPromise
    expect(staleOutcome.status).toBe('superseded')
    expect(search.search({ query: 'session-two-superseding-v3-needle' }).hits.map((h) => h.messageId)).toEqual(['s2-v3'])
    expect(search.search({ query: 'session-two-preempted-v2-needle' }).hits).toHaveLength(0)

    // Same guard for deleteSession mid-read: stale read must NOT resurrect deleted rows
    vi.restoreAllMocks()
    let releaseDeleteRead!: () => void
    let deleteReadStarted!: () => void
    const deleteReadEntered = new Promise<void>((resolve) => {
      deleteReadStarted = resolve
    })
    const deleteReadGate = new Promise<void>((resolve) => {
      releaseDeleteRead = resolve
    })
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      const target = path.resolve(String(p))
      if (target === s2MsgPath) {
        const buf = await realReadFile(p, ...(rest as []))
        deleteReadStarted()
        await deleteReadGate
        return buf
      }
      return realReadFile(p, ...(rest as []))
    })

    const resurrectAttempt = fts.indexSessionAsync(s2.id, true)
    await deleteReadEntered
    fts.deleteSession(s2.id)
    releaseDeleteRead()
    const deleteOutcome = await resurrectAttempt
    expect(deleteOutcome.status).toBe('superseded')
    expect(fts.getStatus().indexedSessions).toBe(1)
  })

  it('P1-4: auto-recovers when SQLITE_CORRUPT occurs during an active background reconcile instead of staying degraded-memory forever', async () => {
    const dataRoot = makeTempDir('pb-p11-p14-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, false)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)
    const logger = new DiagnosticLogger({ logsDir: paths.logsDir })
    loggers.push(logger)

    const proj = repo.createProject({ name: 'HealProj', rootPath: path.join(dataRoot, 'heal'), vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, title: 'Background Corrupt', engine: 'agy' })
    store.saveMessages(sess.id, [
      makeMessage({ id: 'heal-1', role: 'assistant', content: 'background-reconcile-self-heal-needle' })
    ])

    const fts = new SessionFtsIndexService(paths, repo, {
      diagnostics: logger,
      maxCorruptRecoveries: 2,
      reconcileYieldMs: 0
    })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    // Inject a one-shot SQLITE_CORRUPT error inside upsertSessionRowsInDb during background reconcile
    let injected = false
    const ftsInternals = fts as unknown as {
      upsertSessionRowsInDb: (...args: unknown[]) => void
    }
    const origUpsert = ftsInternals.upsertSessionRowsInDb.bind(fts)
    vi.spyOn(ftsInternals, 'upsertSessionRowsInDb').mockImplementation((...args: unknown[]) => {
      if (!injected) {
        injected = true
        const err = new Error('database disk image is malformed') as Error & { code?: string }
        err.code = 'SQLITE_CORRUPT'
        throw err
      }
      return origUpsert(...args)
    })

    // Trigger background reconcile (rebuilding === true when corruption hits)
    fts.scheduleBackgroundReconcile(0)

    // Wait for automatic self-heal recovery to finish and restore healthy ready state!
    await waitForCondition(
      () =>
        injected &&
        fts.getStatus().state === 'ready' &&
        !fts.getStatus().rebuilding &&
        fts.getStatus().indexedSessions === 1
    )

    expect(fts.getStatus().corruptRecoveryCount).toBe(1)
    const healed = search.search({ query: 'background-reconcile-self-heal-needle' })
    expect(healed.searchEngine).toBe('fts5')
    expect(healed.indexState).toBe('ready')
    expect(healed.hits.map((h) => h.messageId)).toEqual(['heal-1'])
  })

  it('P1-5: manual rebuild does not stall on isBusy(), transient Windows read locks do not mark corrupt_skipped, and concurrent ENOENT removes meta cleanly', async () => {
    const dataRoot = makeTempDir('pb-p11-p15-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()
    const db = new PatchbayDatabase(paths, false)
    dbs.push(db)
    const repo = new PatchbayRepository(db.db)
    const store = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'BusyLockProj', rootPath: path.join(dataRoot, 'bl'), vcsType: 'none' })
    const s1 = repo.createSession({ projectId: proj.id, title: 'Busy Session', engine: 'codex' })
    const s2 = repo.createSession({ projectId: proj.id, title: 'Locked Session', engine: 'agy' })
    const s3 = repo.createSession({ projectId: proj.id, title: 'Vanishing Session', engine: 'agy' })

    store.saveMessages(s1.id, [makeMessage({ id: 'b1', role: 'user', content: 'manual-rebuild-while-busy-needle' })])
    store.saveMessages(s2.id, [makeMessage({ id: 'l1', role: 'user', content: 'transient-windows-lock-needle' })])
    store.saveMessages(s3.id, [makeMessage({ id: 'v1', role: 'user', content: 'vanishing-enoent-needle' })])

    // 1. Always-busy runtime: manual rebuildIndexAsync() must complete promptly without stalling
    const fts = new SessionFtsIndexService(paths, repo, {
      isBusy: () => true,
      reconcileYieldMs: 0,
      dirtyDebounceMs: 10_000
    })
    ftsServices.push(fts)
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    searchServices.push(search)

    const manualRes = await fts.rebuildIndexAsync()
    expect(manualRes.ok).toBe(true)
    expect(manualRes.indexedSessions).toBe(3)
    expect(search.search({ query: 'manual-rebuild-while-busy-needle' }).hits.map((h) => h.messageId)).toEqual(['b1'])

    // 2. Transient EBUSY / EPERM read lock must NOT persist corrupt_skipped = 1 and must keep dirty mark
    const s2Path = path.resolve(paths.sessionMessagesPath(s2.id))
    const realReadFileAsync = fs.promises.readFile.bind(fs.promises)
    let remainingAsyncLocks = 1
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      if (remainingAsyncLocks > 0 && path.resolve(String(p)) === s2Path) {
        remainingAsyncLocks -= 1
        const err: NodeJS.ErrnoException = new Error(`EBUSY: resource busy or locked, open '${String(p)}'`)
        err.code = 'EBUSY'
        throw err
      }
      return realReadFileAsync(p, ...(rest as []))
    })

    store.saveMessages(s2.id, [
      makeMessage({ id: 'l2', role: 'assistant', content: 'recovered-after-ebusy-lock-needle' })
    ])
    fts.markSessionDirty(s2.id)
    const lockOutcome = await fts.indexSessionAsync(s2.id, true)
    expect(lockOutcome.status).toBe('transient-error')
    expect(fts.getStatus().pendingDirtySessions).toBeGreaterThanOrEqual(1)

    // Verify DB did NOT mark s2 as corrupt_skipped = 1
    const rawIdx = new Database(paths.searchIndexDbPath, { readonly: true })
    const metaRowAfterLock = rawIdx
      .prepare('SELECT corrupt_skipped FROM session_search_meta WHERE session_id = ?')
      .get(s2.id) as { corrupt_skipped: number } | undefined
    rawIdx.close()
    expect(metaRowAfterLock?.corrupt_skipped).toBe(0)

    // Sync path EPERM lock also preserves dirty state and avoids corrupt_skipped = 1
    const realReadFileSync = fs.readFileSync.bind(fs)
    let remainingSyncLocks = 1
    vi.spyOn(fs, 'readFileSync').mockImplementation((p, ...rest) => {
      if (remainingSyncLocks > 0 && path.resolve(String(p)) === s2Path) {
        remainingSyncLocks -= 1
        const err: NodeJS.ErrnoException = new Error(`EPERM: operation not permitted, open '${String(p)}'`)
        err.code = 'EPERM'
        throw err
      }
      return realReadFileSync(p, ...(rest as []))
    })
    const syncLockOutcome = fts.indexSessionSync(s2.id, true)
    expect(syncLockOutcome.status).toBe('transient-error')
    expect(fts.getStatus().pendingDirtySessions).toBeGreaterThanOrEqual(1)

    // Once transient lock clears, flush cleanly indexes l2!
    await fts.flushDirtySessionsAsync()
    expect(fts.getStatus().pendingDirtySessions).toBe(0)
    const afterLockRes = search.search({ query: 'recovered-after-ebusy-lock-needle' })
    expect(afterLockRes.searchEngine).toBe('fts5')
    expect(afterLockRes.hits.map((h) => h.messageId)).toEqual(['l2'])

    // 3. Concurrent ENOENT between stat and readFile removes session meta cleanly (status: missing, NOT corrupt)
    const s3Path = path.resolve(paths.sessionMessagesPath(s3.id))
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (p, ...rest) => {
      if (path.resolve(String(p)) === s3Path) {
        const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${String(p)}'`)
        err.code = 'ENOENT'
        throw err
      }
      return realReadFileAsync(p, ...(rest as []))
    })

    const enoentOutcome = await fts.indexSessionAsync(s3.id, true)
    expect(enoentOutcome.status).toBe('missing')

    const rawIdx2 = new Database(paths.searchIndexDbPath, { readonly: true })
    const metaRowAfterEnoent = rawIdx2
      .prepare('SELECT session_id FROM session_search_meta WHERE session_id = ?')
      .get(s3.id)
    rawIdx2.close()
    expect(metaRowAfterEnoent).toBeUndefined()
  })
})
