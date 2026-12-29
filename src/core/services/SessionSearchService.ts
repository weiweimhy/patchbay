import fs from 'node:fs'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import { isEngineId } from '@shared/events'
import type {
  ChatMessage,
  RebuildSearchIndexResult,
  Session,
  SessionMessageSearchHit,
  SessionMessageSearchQuery,
  SessionMessageSearchResult,
  SessionSearchEngineMode,
  SessionSearchIndexState,
  SessionSearchIndexStatus
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'
import {
  buildIndexedEntries,
  buildSnippetWithHighlights,
  FTS_INDEX_SCHEMA_VERSION,
  FTS_INDEX_TOKENIZER_SIGNATURE,
  matchEntryAgainstTokens,
  parseSearchQueryTokens,
  rowToIndexedMessageEntry,
  SESSION_SEARCH_MAX_FILE_BYTES,
  SESSION_SEARCH_MAX_QUERY_LENGTH,
  SESSION_SEARCH_MAX_TOKENS,
  type FtsHealthCheckResult,
  type FtsQueryCandidateResult,
  type IndexedMessageEntry,
  type ParsedSearchToken,
  type SessionFtsIndexService
} from '../search/SessionFtsIndexService'

export {
  parseSearchQueryTokens,
  SESSION_SEARCH_MAX_FILE_BYTES,
  SESSION_SEARCH_MAX_QUERY_LENGTH,
  SESSION_SEARCH_MAX_TOKENS
}
export type { ParsedSearchToken }

export const SESSION_SEARCH_MAX_CACHED_SESSIONS = 300
export const SESSION_SEARCH_MAX_CACHE_BYTES = 20 * 1024 * 1024
export const SESSION_SEARCH_DEFAULT_LIMIT = 50
export const SESSION_SEARCH_MAX_LIMIT = 200

export interface SessionSearchServiceOptions {
  maxCachedSessions?: number
  maxCacheBytes?: number
  maxFileBytes?: number
  /** Optional persistent SQLite FTS5 index service. When omitted, uses bounded memory LRU only. */
  ftsIndex?: SessionFtsIndexService | null
}

export interface SessionSearchCacheStats {
  sessionCount: number
  totalBytes: number
  maxSessions: number
  maxBytes: number
}

interface CachedSessionIndex {
  sessionId: string
  mtimeMs: number
  fileSize: number
  byteSize: number
  entries: IndexedMessageEntry[]
}

function isSideChat(session: Pick<Session, 'tags'>): boolean {
  return Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
}

/**
 * Cross-session full-text search service.
 *
 * - When configured with `SessionFtsIndexService`, queries the isolated persistent SQLite FTS5
 *   (`trigram case_sensitive 0`) index with hybrid `< 3`-char `LIKE` planning and automatically
 *   falls back to bounded memory LRU / cold streaming if FTS5 is unavailable or corrupted.
 * - Without `ftsIndex` (or during fallback), reads private `sessions/<id>/messages.json` directly
 *   with a bounded in-memory LRU index (default 300 sessions / 20MB) and cold-session streaming.
 * - Silently skips corrupted/unreadable files and excludes internal side-chat sessions by default.
 */
export class SessionSearchService {
  private readonly maxCachedSessions: number
  private readonly maxCacheBytes: number
  private readonly maxFileBytes: number
  private readonly ftsIndex: SessionFtsIndexService | null
  private readonly cache = new Map<string, CachedSessionIndex>()
  private cachedBytes = 0

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly repo: Pick<PatchbayRepository, 'listSessions' | 'listProjects'>,
    options?: SessionSearchServiceOptions
  ) {
    this.maxCachedSessions = Math.max(
      1,
      Math.floor(options?.maxCachedSessions ?? SESSION_SEARCH_MAX_CACHED_SESSIONS)
    )
    this.maxCacheBytes = Math.max(
      256,
      Math.floor(options?.maxCacheBytes ?? SESSION_SEARCH_MAX_CACHE_BYTES)
    )
    this.maxFileBytes = Math.max(
      1024,
      Math.floor(options?.maxFileBytes ?? SESSION_SEARCH_MAX_FILE_BYTES)
    )
    this.ftsIndex = options?.ftsIndex ?? null
  }

  getCacheStats(): SessionSearchCacheStats {
    return {
      sessionCount: this.cache.size,
      totalBytes: this.cachedBytes,
      maxSessions: this.maxCachedSessions,
      maxBytes: this.maxCacheBytes
    }
  }

  private evictMemorySession(sessionId: string): void {
    const existing = this.cache.get(sessionId)
    if (!existing) return
    this.cache.delete(sessionId)
    this.cachedBytes = Math.max(0, this.cachedBytes - existing.byteSize)
  }

  invalidateSession(sessionId: string): void {
    this.evictMemorySession(sessionId)
    this.ftsIndex?.deleteSession(sessionId)
  }

  markSessionDirty(sessionId: string): void {
    this.evictMemorySession(sessionId)
    this.ftsIndex?.markSessionDirty(sessionId)
  }

  clearCache(): void {
    this.cache.clear()
    this.cachedBytes = 0
    this.ftsIndex?.resetForReconcile()
  }

  resetPersistentIndexForReconcile(scheduleReconcile = true): void {
    this.cache.clear()
    this.cachedBytes = 0
    this.ftsIndex?.resetForReconcile(scheduleReconcile)
  }

  scheduleBackgroundReconcile(delayMs?: number): void {
    this.ftsIndex?.scheduleBackgroundReconcile(delayMs)
  }

  getIndexStatus(): SessionSearchIndexStatus {
    if (this.ftsIndex) {
      return this.ftsIndex.getStatus()
    }
    let totalSessions = 0
    try {
      totalSessions = this.repo.listSessions().filter((s) => !isSideChat(s)).length
    } catch {
      totalSessions = 0
    }
    return {
      state: 'disabled',
      engine: 'memory-fallback',
      dbPath: null,
      sqliteVersion: null,
      fts5Available: false,
      tokenizer: FTS_INDEX_TOKENIZER_SIGNATURE,
      schemaVersion: FTS_INDEX_SCHEMA_VERSION,
      indexedSessions: 0,
      indexedMessages: 0,
      totalSessions,
      pendingDirtySessions: 0,
      dbSizeBytes: 0,
      lastReconcileAt: null,
      rebuilding: false,
      corruptRecoveryCount: 0,
      degradedReason: null
    }
  }

  checkIndexHealth(): FtsHealthCheckResult {
    if (this.ftsIndex) {
      return this.ftsIndex.checkHealth()
    }
    return {
      ok: true,
      state: 'disabled',
      sqliteVersion: null,
      fts5Available: false,
      quickCheckOk: false,
      ftsIntegrityOk: false,
      details: ['FTS5 index is disabled'],
      corruptRecoveryCount: 0,
      degradedReason: null
    }
  }

  async rebuildIndexAsync(): Promise<RebuildSearchIndexResult> {
    if (!this.ftsIndex) {
      return {
        ok: false,
        indexedSessions: 0,
        indexedMessages: 0,
        removedOrphanSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: 0,
        status: this.getIndexStatus(),
        error: 'FTS5 persistent index is not configured'
      }
    }
    this.cache.clear()
    this.cachedBytes = 0
    return this.ftsIndex.rebuildIndexAsync()
  }

  dispose(): void {
    this.cache.clear()
    this.cachedBytes = 0
    this.ftsIndex?.dispose()
  }

  private getCurrentIndexStateSnapshot(): SessionSearchIndexState {
    if (!this.ftsIndex) return 'disabled'
    if (this.ftsIndex.isDegraded()) return 'degraded-memory'
    return this.ftsIndex.getStatus().state
  }

  private evictOldestUntilFits(incomingBytes: number): void {
    while (
      this.cache.size > 0 &&
      (this.cache.size >= this.maxCachedSessions ||
        this.cachedBytes + incomingBytes > this.maxCacheBytes)
    ) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.cache.get(oldestKey)
      this.cache.delete(oldestKey)
      if (oldest) {
        this.cachedBytes = Math.max(0, this.cachedBytes - oldest.byteSize)
      }
    }
  }

  private parseAndBuildIndexedEntries(
    rawBuf: Buffer,
    mtimeMs: number,
    fileSize: number
  ):
    | { status: 'corrupt' }
    | { status: 'ok'; mtimeMs: number; fileSize: number; entries: IndexedMessageEntry[]; byteSize: number } {
    let decoded: string
    try {
      decoded = stripUtf8Bom(new TextDecoder('utf-8', { fatal: true }).decode(rawBuf))
    } catch {
      return { status: 'corrupt' }
    }

    if (!decoded.trim()) {
      return { status: 'corrupt' }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch {
      return { status: 'corrupt' }
    }

    if (!Array.isArray(parsed)) {
      return { status: 'corrupt' }
    }

    const built = buildIndexedEntries(parsed as ChatMessage[])
    return {
      status: 'ok',
      mtimeMs,
      fileSize,
      entries: built.entries,
      byteSize: built.byteSize
    }
  }

  private readAndIndexFile(
    filePath: string,
    stat: fs.Stats
  ):
    | { status: 'corrupt' }
    | { status: 'ok'; mtimeMs: number; fileSize: number; entries: IndexedMessageEntry[]; byteSize: number } {
    if (!stat.isFile() || stat.size <= 0 || stat.size > this.maxFileBytes) {
      return { status: 'corrupt' }
    }

    let rawBuf: Buffer
    try {
      rawBuf = fs.readFileSync(filePath)
    } catch {
      return { status: 'corrupt' }
    }

    return this.parseAndBuildIndexedEntries(rawBuf, stat.mtimeMs, stat.size)
  }

  private async readAndIndexFileAsync(
    filePath: string,
    stat: fs.Stats
  ): Promise<
    | { status: 'corrupt' }
    | { status: 'ok'; mtimeMs: number; fileSize: number; entries: IndexedMessageEntry[]; byteSize: number }
  > {
    if (!stat.isFile() || stat.size <= 0 || stat.size > this.maxFileBytes) {
      return { status: 'corrupt' }
    }

    let rawBuf: Buffer
    try {
      rawBuf = await fs.promises.readFile(filePath)
    } catch {
      return { status: 'corrupt' }
    }

    return this.parseAndBuildIndexedEntries(rawBuf, stat.mtimeMs, stat.size)
  }

  private loadSessionEntries(
    sessionId: string,
    scanBudget: { admittedCount: number; admittedBytes: number }
  ):
    | { status: 'missing' }
    | { status: 'corrupt' }
    | { status: 'ok'; entries: IndexedMessageEntry[]; cacheHit: boolean; streamedCold: boolean } {
    let filePath: string
    try {
      filePath = this.paths.sessionMessagesPath(sessionId)
    } catch {
      this.evictMemorySession(sessionId)
      return { status: 'corrupt' }
    }

    let stat: fs.Stats | undefined
    try {
      stat = fs.statSync(filePath, { throwIfNoEntry: false })
    } catch {
      this.evictMemorySession(sessionId)
      return { status: 'corrupt' }
    }

    if (!stat) {
      this.evictMemorySession(sessionId)
      return { status: 'missing' }
    }

    const cached = this.cache.get(sessionId)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.fileSize === stat.size) {
      // Refresh LRU order and count toward this scan's hot-cache budget so older cold sessions
      // scanned later in the same pass do not evict hotter sessions.
      this.cache.delete(sessionId)
      this.cache.set(sessionId, cached)
      scanBudget.admittedCount += 1
      scanBudget.admittedBytes += cached.byteSize
      return { status: 'ok', entries: cached.entries, cacheHit: true, streamedCold: false }
    }

    // Remove stale cache entry before re-reading
    if (cached) {
      this.evictMemorySession(sessionId)
    }

    const loaded = this.readAndIndexFile(filePath, stat)
    if (loaded.status !== 'ok') {
      return loaded
    }
    return this.finalizeLoadedSessionEntries(sessionId, loaded, scanBudget)
  }

  private finalizeLoadedSessionEntries(
    sessionId: string,
    loaded: { status: 'ok'; mtimeMs: number; fileSize: number; entries: IndexedMessageEntry[]; byteSize: number },
    scanBudget: { admittedCount: number; admittedBytes: number }
  ): { status: 'ok'; entries: IndexedMessageEntry[]; cacheHit: boolean; streamedCold: boolean } {
    const canAdmitToCache =
      loaded.byteSize <= this.maxCacheBytes &&
      scanBudget.admittedCount < this.maxCachedSessions &&
      scanBudget.admittedBytes + loaded.byteSize <= this.maxCacheBytes

    if (canAdmitToCache) {
      this.evictOldestUntilFits(loaded.byteSize)
      if (
        this.cache.size < this.maxCachedSessions &&
        this.cachedBytes + loaded.byteSize <= this.maxCacheBytes
      ) {
        const nextEntry: CachedSessionIndex = {
          sessionId,
          mtimeMs: loaded.mtimeMs,
          fileSize: loaded.fileSize,
          byteSize: loaded.byteSize,
          entries: loaded.entries
        }
        this.cache.set(sessionId, nextEntry)
        this.cachedBytes += loaded.byteSize
        scanBudget.admittedCount += 1
        scanBudget.admittedBytes += loaded.byteSize
        return { status: 'ok', entries: loaded.entries, cacheHit: false, streamedCold: false }
      }
    }

    // Cold streaming scan: return entries for immediate matching without retaining in memory
    return { status: 'ok', entries: loaded.entries, cacheHit: false, streamedCold: true }
  }

  private async loadSessionEntriesAsync(
    sessionId: string,
    scanBudget: { admittedCount: number; admittedBytes: number }
  ): Promise<
    | { status: 'missing' }
    | { status: 'corrupt' }
    | { status: 'ok'; entries: IndexedMessageEntry[]; cacheHit: boolean; streamedCold: boolean }
  > {
    let filePath: string
    try {
      filePath = this.paths.sessionMessagesPath(sessionId)
    } catch {
      this.evictMemorySession(sessionId)
      return { status: 'corrupt' }
    }

    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.evictMemorySession(sessionId)
        return { status: 'missing' }
      }
      this.evictMemorySession(sessionId)
      return { status: 'corrupt' }
    }

    const cached = this.cache.get(sessionId)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.fileSize === stat.size) {
      this.cache.delete(sessionId)
      this.cache.set(sessionId, cached)
      scanBudget.admittedCount += 1
      scanBudget.admittedBytes += cached.byteSize
      return { status: 'ok', entries: cached.entries, cacheHit: true, streamedCold: false }
    }

    if (cached) {
      this.evictMemorySession(sessionId)
    }

    const loaded = await this.readAndIndexFileAsync(filePath, stat)
    if (loaded.status !== 'ok') {
      return loaded
    }

    return this.finalizeLoadedSessionEntries(sessionId, loaded, scanBudget)
  }

  private prepareSearchContext(input: SessionMessageSearchQuery): {
    rawQuery: string
    tokens: ParsedSearchToken[]
    limit: number
    projectNameById: Map<string, string>
    candidateSessions: Session[]
  } | null {
    const rawQuery = typeof input?.query === 'string' ? input.query.trim() : ''
    const tokens = parseSearchQueryTokens(rawQuery)
    if (tokens.length === 0) return null

    const rawLimit =
      typeof input.limit === 'number' && Number.isFinite(input.limit)
        ? Math.floor(input.limit)
        : SESSION_SEARCH_DEFAULT_LIMIT
    const limit = Math.max(1, Math.min(SESSION_SEARCH_MAX_LIMIT, rawLimit))

    const projectFilter =
      typeof input.projectId === 'string' && input.projectId.trim().length > 0
        ? input.projectId.trim()
        : null
    const engineFilter = isEngineId(input.engine) ? input.engine : null
    const includeSideChats = input.includeSideChats === true
    const includeArchived = input.includeArchived !== false

    const projects = this.repo.listProjects()
    const projectNameById = new Map<string, string>(projects.map((p) => [p.id, p.name]))
    const allSessions = projectFilter ? this.repo.listSessions(projectFilter) : this.repo.listSessions()
    const candidateSessions = allSessions
      .filter((s) => {
        if (!includeSideChats && isSideChat(s)) return false
        if (!includeArchived && s.archivedAt !== null) return false
        if (engineFilter && s.engine !== engineFilter) return false
        return true
      })
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.createdAt - a.createdAt)

    return { rawQuery, tokens, limit, projectNameById, candidateSessions }
  }

  private buildHitFromEntry(
    session: Session,
    entry: IndexedMessageEntry,
    tokens: readonly ParsedSearchToken[],
    projectNameById: Map<string, string>
  ): SessionMessageSearchHit | null {
    const matchedField = matchEntryAgainstTokens(entry, tokens)
    if (!matchedField) return null
    const snippetInfo = buildSnippetWithHighlights(matchedField, tokens)
    return {
      sessionId: session.id,
      projectId: session.projectId,
      projectName: projectNameById.get(session.projectId) ?? '未知项目',
      sessionTitle: session.title,
      engine: session.engine,
      archived: session.archivedAt !== null,
      messageIndex: entry.messageIndex,
      messageId: entry.messageId,
      role: entry.role,
      timestamp: entry.timestamp || session.lastActiveAt,
      snippet: snippetInfo.snippet,
      matchStart: snippetInfo.matchStart,
      matchEnd: snippetInfo.matchEnd,
      matchRanges: snippetInfo.matchRanges,
      matchedField: matchedField.field
    }
  }

  private appendSessionMatches(
    session: Session,
    entries: IndexedMessageEntry[],
    tokens: readonly ParsedSearchToken[],
    limit: number,
    projectNameById: Map<string, string>,
    hits: SessionMessageSearchHit[],
    counters: { totalMatches: number; truncated: boolean }
  ): boolean {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      const hit = this.buildHitFromEntry(session, entry, tokens, projectNameById)
      if (!hit) continue

      counters.totalMatches += 1
      if (hits.length >= limit) {
        counters.truncated = true
        return false
      }
      hits.push(hit)
    }
    return true
  }

  private collectFtsHits(
    ftsRes: FtsQueryCandidateResult,
    sessionById: Map<string, Session>,
    tokens: readonly ParsedSearchToken[],
    projectNameById: Map<string, string>,
    maxToCollect: number
  ): SessionMessageSearchHit[] {
    const hits: SessionMessageSearchHit[] = []
    for (const row of ftsRes.matchedRows) {
      const session = sessionById.get(row.session_id)
      if (!session) continue
      const entry = rowToIndexedMessageEntry(row)
      const hit = this.buildHitFromEntry(session, entry, tokens, projectNameById)
      if (!hit) continue
      hits.push(hit)
      if (hits.length >= maxToCollect) {
        break
      }
    }
    return hits
  }

  private finalizeFtsAndStreamHits(
    ctx: {
      rawQuery: string
      limit: number
      candidateSessions: Session[]
    },
    ftsRes: FtsQueryCandidateResult,
    ftsHits: SessionMessageSearchHit[],
    streamHits: SessionMessageSearchHit[],
    streamStats: {
      scannedSessions: number
      cacheHits: number
      streamedColdSessions: number
      skippedCorruptSessions: number
    },
    startedAt: number
  ): SessionMessageSearchResult {
    const indexState = this.getCurrentIndexStateSnapshot()
    const engineMode: SessionSearchEngineMode =
      ftsRes.unindexedSessions.length > 0 ? 'fts5-hybrid' : ftsRes.engineMode

    let merged: SessionMessageSearchHit[]
    if (streamHits.length === 0) {
      merged = ftsHits
    } else if (ftsHits.length === 0) {
      merged = streamHits
    } else {
      const rankById = new Map<string, number>(ctx.candidateSessions.map((s, idx) => [s.id, idx]))
      merged = [...ftsHits, ...streamHits].sort(
        (a, b) =>
          (rankById.get(a.sessionId) ?? Number.MAX_SAFE_INTEGER) -
            (rankById.get(b.sessionId) ?? Number.MAX_SAFE_INTEGER) ||
          b.messageIndex - a.messageIndex
      )
    }

    const truncated = merged.length > ctx.limit
    const finalHits = truncated ? merged.slice(0, ctx.limit) : merged
    const totalMatches = truncated ? ctx.limit + 1 : finalHits.length

    return {
      query: ctx.rawQuery,
      hits: finalHits,
      totalMatches,
      truncated,
      scannedSessions: ftsRes.indexedSessionCount + streamStats.scannedSessions,
      cacheHits: streamStats.cacheHits,
      streamedColdSessions: streamStats.streamedColdSessions,
      skippedCorruptSessions: ftsRes.corruptSessionCount + streamStats.skippedCorruptSessions,
      durationMs: Date.now() - startedAt,
      searchEngine: engineMode,
      indexState
    }
  }

  private runMemorySearchSync(
    ctx: {
      rawQuery: string
      tokens: ParsedSearchToken[]
      limit: number
      projectNameById: Map<string, string>
      candidateSessions: Session[]
    },
    startedAt: number,
    indexState: SessionSearchIndexState
  ): SessionMessageSearchResult {
    const hits: SessionMessageSearchHit[] = []
    const counters = { totalMatches: 0, truncated: false }
    let scannedSessions = 0
    let cacheHits = 0
    let streamedColdSessions = 0
    let skippedCorruptSessions = 0
    const scanBudget = { admittedCount: 0, admittedBytes: 0 }

    for (const session of ctx.candidateSessions) {
      const loaded = this.loadSessionEntries(session.id, scanBudget)
      if (loaded.status === 'missing') continue
      if (loaded.status === 'corrupt') {
        skippedCorruptSessions += 1
        continue
      }

      scannedSessions += 1
      if (loaded.cacheHit) cacheHits += 1
      if (loaded.streamedCold) streamedColdSessions += 1

      if (
        !this.appendSessionMatches(
          session,
          loaded.entries,
          ctx.tokens,
          ctx.limit,
          ctx.projectNameById,
          hits,
          counters
        )
      ) {
        break
      }
    }

    return {
      query: ctx.rawQuery,
      hits,
      totalMatches: counters.totalMatches,
      truncated: counters.truncated,
      scannedSessions,
      cacheHits,
      streamedColdSessions,
      skippedCorruptSessions,
      durationMs: Date.now() - startedAt,
      searchEngine: 'memory-fallback',
      indexState
    }
  }

  private async runMemorySearchAsync(
    ctx: {
      rawQuery: string
      tokens: ParsedSearchToken[]
      limit: number
      projectNameById: Map<string, string>
      candidateSessions: Session[]
    },
    startedAt: number,
    indexState: SessionSearchIndexState
  ): Promise<SessionMessageSearchResult> {
    const hits: SessionMessageSearchHit[] = []
    const counters = { totalMatches: 0, truncated: false }
    let scannedSessions = 0
    let cacheHits = 0
    let streamedColdSessions = 0
    let skippedCorruptSessions = 0
    const scanBudget = { admittedCount: 0, admittedBytes: 0 }

    for (const session of ctx.candidateSessions) {
      const loaded = await this.loadSessionEntriesAsync(session.id, scanBudget)
      if (loaded.status === 'missing') continue
      if (loaded.status === 'corrupt') {
        skippedCorruptSessions += 1
        continue
      }

      scannedSessions += 1
      if (loaded.cacheHit) cacheHits += 1
      if (loaded.streamedCold) streamedColdSessions += 1

      if (
        !this.appendSessionMatches(
          session,
          loaded.entries,
          ctx.tokens,
          ctx.limit,
          ctx.projectNameById,
          hits,
          counters
        )
      ) {
        break
      }
    }

    return {
      query: ctx.rawQuery,
      hits,
      totalMatches: counters.totalMatches,
      truncated: counters.truncated,
      scannedSessions,
      cacheHits,
      streamedColdSessions,
      skippedCorruptSessions,
      durationMs: Date.now() - startedAt,
      searchEngine: 'memory-fallback',
      indexState
    }
  }

  search(input: SessionMessageSearchQuery): SessionMessageSearchResult {
    const startedAt = Date.now()
    const ctx = this.prepareSearchContext(input)
    if (!ctx) {
      const indexState = this.getCurrentIndexStateSnapshot()
      return {
        query: typeof input?.query === 'string' ? input.query.trim() : '',
        hits: [],
        totalMatches: 0,
        truncated: false,
        scannedSessions: 0,
        cacheHits: 0,
        streamedColdSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: Date.now() - startedAt,
        searchEngine:
          indexState === 'ready' || indexState === 'indexing' ? 'fts5' : 'memory-fallback',
        indexState
      }
    }

    if (this.ftsIndex) {
      const ftsRes = this.ftsIndex.querySessionsSync(
        ctx.candidateSessions,
        ctx.tokens,
        ctx.limit
      )
      if (ftsRes) {
        const sessionById = new Map<string, Session>(ctx.candidateSessions.map((s) => [s.id, s]))
        const ftsHits = this.collectFtsHits(
          ftsRes,
          sessionById,
          ctx.tokens,
          ctx.projectNameById,
          ctx.limit + 1
        )
        const streamHits: SessionMessageSearchHit[] = []
        const streamCounters = { totalMatches: 0, truncated: false }
        let streamScanned = 0
        let streamCacheHits = 0
        let streamCold = 0
        let streamCorrupt = 0

        if (ftsRes.unindexedSessions.length > 0) {
          const scanBudget = { admittedCount: 0, admittedBytes: 0 }
          for (const session of ftsRes.unindexedSessions) {
            const loaded = this.loadSessionEntries(session.id, scanBudget)
            if (loaded.status === 'missing') continue
            if (loaded.status === 'corrupt') {
              streamCorrupt += 1
              continue
            }
            streamScanned += 1
            if (loaded.cacheHit) streamCacheHits += 1
            if (loaded.streamedCold) streamCold += 1
            if (
              !this.appendSessionMatches(
                session,
                loaded.entries,
                ctx.tokens,
                ctx.limit + 1,
                ctx.projectNameById,
                streamHits,
                streamCounters
              )
            ) {
              break
            }
          }
        }

        return this.finalizeFtsAndStreamHits(
          ctx,
          ftsRes,
          ftsHits,
          streamHits,
          {
            scannedSessions: streamScanned,
            cacheHits: streamCacheHits,
            streamedColdSessions: streamCold,
            skippedCorruptSessions: streamCorrupt
          },
          startedAt
        )
      }

      return this.runMemorySearchSync(
        ctx,
        startedAt,
        this.ftsIndex.isDegraded() ? 'degraded-memory' : 'disabled'
      )
    }

    return this.runMemorySearchSync(ctx, startedAt, 'disabled')
  }

  async searchAsync(input: SessionMessageSearchQuery): Promise<SessionMessageSearchResult> {
    const startedAt = Date.now()
    const ctx = this.prepareSearchContext(input)
    if (!ctx) {
      const indexState = this.getCurrentIndexStateSnapshot()
      return {
        query: typeof input?.query === 'string' ? input.query.trim() : '',
        hits: [],
        totalMatches: 0,
        truncated: false,
        scannedSessions: 0,
        cacheHits: 0,
        streamedColdSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: Date.now() - startedAt,
        searchEngine:
          indexState === 'ready' || indexState === 'indexing' ? 'fts5' : 'memory-fallback',
        indexState
      }
    }

    if (this.ftsIndex) {
      const ftsRes = await this.ftsIndex.querySessionsAsync(
        ctx.candidateSessions,
        ctx.tokens,
        ctx.limit
      )
      if (ftsRes) {
        const sessionById = new Map<string, Session>(ctx.candidateSessions.map((s) => [s.id, s]))
        const ftsHits = this.collectFtsHits(
          ftsRes,
          sessionById,
          ctx.tokens,
          ctx.projectNameById,
          ctx.limit + 1
        )
        const streamHits: SessionMessageSearchHit[] = []
        const streamCounters = { totalMatches: 0, truncated: false }
        let streamScanned = 0
        let streamCacheHits = 0
        let streamCold = 0
        let streamCorrupt = 0

        if (ftsRes.unindexedSessions.length > 0) {
          const scanBudget = { admittedCount: 0, admittedBytes: 0 }
          for (const session of ftsRes.unindexedSessions) {
            const loaded = await this.loadSessionEntriesAsync(session.id, scanBudget)
            if (loaded.status === 'missing') continue
            if (loaded.status === 'corrupt') {
              streamCorrupt += 1
              continue
            }
            streamScanned += 1
            if (loaded.cacheHit) streamCacheHits += 1
            if (loaded.streamedCold) streamCold += 1
            if (
              !this.appendSessionMatches(
                session,
                loaded.entries,
                ctx.tokens,
                ctx.limit + 1,
                ctx.projectNameById,
                streamHits,
                streamCounters
              )
            ) {
              break
            }
          }
        }

        return this.finalizeFtsAndStreamHits(
          ctx,
          ftsRes,
          ftsHits,
          streamHits,
          {
            scannedSessions: streamScanned,
            cacheHits: streamCacheHits,
            streamedColdSessions: streamCold,
            skippedCorruptSessions: streamCorrupt
          },
          startedAt
        )
      }

      return this.runMemorySearchAsync(
        ctx,
        startedAt,
        this.ftsIndex.isDegraded() ? 'degraded-memory' : 'disabled'
      )
    }

    return this.runMemorySearchAsync(ctx, startedAt, 'disabled')
  }
}
