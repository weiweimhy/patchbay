import fs from 'node:fs'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  ChatMessage,
  Session,
  SessionMessageSearchHit,
  SessionMessageSearchQuery,
  SessionMessageSearchResult,
  SessionSearchMatchedField
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'

export const SESSION_SEARCH_MAX_CACHED_SESSIONS = 300
export const SESSION_SEARCH_MAX_CACHE_BYTES = 20 * 1024 * 1024
export const SESSION_SEARCH_MAX_FILE_BYTES = 32 * 1024 * 1024
export const SESSION_SEARCH_DEFAULT_LIMIT = 50
export const SESSION_SEARCH_MAX_LIMIT = 200
export const SESSION_SEARCH_MAX_QUERY_LENGTH = 500
export const SESSION_SEARCH_MAX_TOKENS = 16

const SNIPPET_WINDOW_CHARS = 160
const SNIPPET_LEAD_CHARS = 48
const ENTRY_BASE_OVERHEAD_BYTES = 128

const DATA_URI_BASE64_RE = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=\r\n]{48,}/g
const RAW_LARGE_BASE64_RE = /[A-Za-z0-9+/]{512,}={0,2}/g

export interface SessionSearchServiceOptions {
  maxCachedSessions?: number
  maxCacheBytes?: number
  maxFileBytes?: number
}

export interface SessionSearchCacheStats {
  sessionCount: number
  totalBytes: number
  maxSessions: number
  maxBytes: number
}

interface IndexedField {
  field: SessionSearchMatchedField
  text: string
  lower: string
}

interface IndexedMessageEntry {
  messageIndex: number
  messageId: string
  role: ChatMessage['role']
  timestamp: number
  fields: IndexedField[]
  byteSize: number
}

interface CachedSessionIndex {
  sessionId: string
  mtimeMs: number
  fileSize: number
  byteSize: number
  entries: IndexedMessageEntry[]
}

export interface ParsedSearchToken {
  text: string
  lower: string
  exactPhrase: boolean
}

function normalizeSearchableText(raw: string): string {
  if (!raw) return ''
  return raw
    .replace(DATA_URI_BASE64_RE, '[image]')
    .replace(RAW_LARGE_BASE64_RE, '[binary]')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Parses a user query into AND-combined lowercase tokens, supporting
 * double-quoted exact phrases (`"exact phrase"`) alongside bare terms.
 */
export function parseSearchQueryTokens(rawQuery: string): ParsedSearchToken[] {
  const clamped = rawQuery.trim().slice(0, SESSION_SEARCH_MAX_QUERY_LENGTH)
  if (!clamped) return []

  const tokens: ParsedSearchToken[] = []
  const seen = new Set<string>()
  let i = 0

  while (i < clamped.length && tokens.length < SESSION_SEARCH_MAX_TOKENS) {
    while (i < clamped.length && /\s/.test(clamped[i]!)) i++
    if (i >= clamped.length) break

    if (clamped[i] === '"') {
      i++
      const start = i
      while (i < clamped.length && clamped[i] !== '"') i++
      const rawPhrase = clamped.slice(start, i)
      if (i < clamped.length && clamped[i] === '"') i++
      const normalized = rawPhrase.replace(/\s+/g, ' ').trim()
      if (normalized) {
        const lower = normalized.toLowerCase()
        if (!seen.has(lower)) {
          seen.add(lower)
          tokens.push({ text: normalized, lower, exactPhrase: true })
        }
      }
      continue
    }

    const start = i
    while (i < clamped.length && !/\s/.test(clamped[i]!) && clamped[i] !== '"') i++
    const term = clamped.slice(start, i).trim()
    if (term) {
      const lower = term.toLowerCase()
      if (!seen.has(lower)) {
        seen.add(lower)
        tokens.push({ text: term, lower, exactPhrase: false })
      }
    }
  }

  return tokens
}

function extractMessageFields(msg: ChatMessage): IndexedField[] {
  const fields: IndexedField[] = []

  const contentParts: string[] = []
  if (msg.role === 'checkpoint' && msg.checkpoint) {
    if (typeof msg.checkpoint.checkpointId === 'string' && msg.checkpoint.checkpointId) {
      contentParts.push(msg.checkpoint.checkpointId)
    }
    if (typeof msg.checkpoint.summaryMarkdown === 'string' && msg.checkpoint.summaryMarkdown) {
      contentParts.push(msg.checkpoint.summaryMarkdown)
    }
  }
  if (typeof msg.content === 'string' && msg.content) {
    contentParts.push(msg.content)
  }
  if (Array.isArray(msg.warnings) && msg.warnings.length > 0) {
    for (const w of msg.warnings) {
      if (typeof w === 'string' && w) contentParts.push(w)
    }
  }
  const contentText = normalizeSearchableText(contentParts.join(' '))
  if (contentText) {
    fields.push({ field: 'content', text: contentText, lower: contentText.toLowerCase() })
  }

  if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
    const toolParts: string[] = []
    for (const tc of msg.toolCalls) {
      if (!tc || typeof tc !== 'object') continue
      if (typeof tc.name === 'string' && tc.name) toolParts.push(tc.name)
      if (typeof tc.argsPreview === 'string' && tc.argsPreview) toolParts.push(tc.argsPreview)
      if (typeof tc.outputPreview === 'string' && tc.outputPreview) toolParts.push(tc.outputPreview)
    }
    const toolText = normalizeSearchableText(toolParts.join(' '))
    if (toolText) {
      fields.push({ field: 'toolCalls', text: toolText, lower: toolText.toLowerCase() })
    }
  }

  if ((Array.isArray(msg.steps) && msg.steps.length > 0) || typeof msg.stepsExplanation === 'string') {
    const stepParts: string[] = []
    if (typeof msg.stepsExplanation === 'string' && msg.stepsExplanation) {
      stepParts.push(msg.stepsExplanation)
    }
    if (Array.isArray(msg.steps)) {
      for (const step of msg.steps) {
        if (step && typeof step.title === 'string' && step.title) {
          stepParts.push(step.title)
        }
      }
    }
    const stepText = normalizeSearchableText(stepParts.join(' '))
    if (stepText) {
      fields.push({ field: 'steps', text: stepText, lower: stepText.toLowerCase() })
    }
  }

  if (typeof msg.thinking === 'string' && msg.thinking) {
    const thinkingText = normalizeSearchableText(msg.thinking)
    if (thinkingText) {
      fields.push({ field: 'thinking', text: thinkingText, lower: thinkingText.toLowerCase() })
    }
  }

  return fields
}

function buildIndexedEntries(messages: ChatMessage[]): {
  entries: IndexedMessageEntry[]
  byteSize: number
} {
  const entries: IndexedMessageEntry[] = []
  let totalBytes = 64

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || typeof msg !== 'object') continue
    const fields = extractMessageFields(msg)
    if (fields.length === 0) continue

    let entryBytes = ENTRY_BASE_OVERHEAD_BYTES
    for (const f of fields) {
      // UTF-16 estimate for both original and lowercased strings
      entryBytes += (f.text.length + f.lower.length) * 2
    }

    const messageId =
      typeof msg.id === 'string' && msg.id.trim().length > 0 ? msg.id : `msg-${i}`
    const role: ChatMessage['role'] =
      msg.role === 'user' ||
      msg.role === 'assistant' ||
      msg.role === 'system' ||
      msg.role === 'checkpoint'
        ? msg.role
        : 'assistant'
    const timestamp =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) ? msg.createdAt : 0

    entries.push({
      messageIndex: i,
      messageId,
      role,
      timestamp,
      fields,
      byteSize: entryBytes
    })
    totalBytes += entryBytes
  }

  return { entries, byteSize: totalBytes }
}

function mergeRanges(
  ranges: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  if (ranges.length <= 1) return ranges
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = [sorted[0]!]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const prev = merged[merged.length - 1]!
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end)
    } else {
      merged.push({ ...cur })
    }
  }
  return merged
}

function buildSnippetWithHighlights(
  field: IndexedField,
  tokens: readonly ParsedSearchToken[]
): {
  snippet: string
  matchStart: number
  matchEnd: number
  matchRanges: Array<{ start: number; end: number }>
} {
  const { text, lower } = field
  let anchorPos = -1
  let anchorLen = 0

  for (const token of tokens) {
    const idx = lower.indexOf(token.lower)
    if (idx >= 0 && (anchorPos < 0 || idx < anchorPos)) {
      anchorPos = idx
      anchorLen = token.lower.length
    }
  }

  if (anchorPos < 0) {
    const fallback = text.length > SNIPPET_WINDOW_CHARS
      ? `${text.slice(0, SNIPPET_WINDOW_CHARS - 1)}…`
      : text
    return { snippet: fallback, matchStart: 0, matchEnd: 0, matchRanges: [] }
  }

  let winStart = Math.max(0, anchorPos - SNIPPET_LEAD_CHARS)
  if (winStart > 0) {
    const nextSpace = text.indexOf(' ', winStart)
    if (nextSpace > winStart && nextSpace < anchorPos && nextSpace - winStart <= 14) {
      winStart = nextSpace + 1
    }
  }

  const desiredEnd = Math.max(anchorPos + anchorLen + 24, winStart + SNIPPET_WINDOW_CHARS)
  let winEnd = Math.min(text.length, desiredEnd)
  if (winEnd < text.length) {
    const prevSpace = text.lastIndexOf(' ', winEnd)
    if (prevSpace > anchorPos + anchorLen && winEnd - prevSpace <= 14) {
      winEnd = prevSpace
    }
  }

  const prefix = winStart > 0 ? '…' : ''
  const suffix = winEnd < text.length ? '…' : ''
  const body = text.slice(winStart, winEnd)
  const snippet = `${prefix}${body}${suffix}`
  const snippetLower = snippet.toLowerCase()

  const rawRanges: Array<{ start: number; end: number }> = []
  for (const token of tokens) {
    if (!token.lower) continue
    let searchFrom = prefix.length
    const limitEnd = snippetLower.length - suffix.length
    while (searchFrom < limitEnd) {
      const found = snippetLower.indexOf(token.lower, searchFrom)
      if (found < 0 || found >= limitEnd) break
      const end = Math.min(limitEnd, found + token.lower.length)
      rawRanges.push({ start: found, end })
      searchFrom = end
      if (rawRanges.length >= 24) break
    }
  }

  const matchRanges = mergeRanges(rawRanges)
  const primary = matchRanges[0] ?? {
    start: prefix.length + Math.max(0, anchorPos - winStart),
    end: Math.min(
      snippet.length - suffix.length,
      prefix.length + Math.max(0, anchorPos - winStart) + anchorLen
    )
  }

  return {
    snippet,
    matchStart: primary.start,
    matchEnd: primary.end,
    matchRanges
  }
}

const FIELD_PRIORITY: Record<SessionSearchMatchedField, number> = {
  content: 0,
  toolCalls: 1,
  steps: 2,
  thinking: 3
}

function matchEntryAgainstTokens(
  entry: IndexedMessageEntry,
  tokens: readonly ParsedSearchToken[]
): IndexedField | null {
  if (tokens.length === 0 || entry.fields.length === 0) return null

  const fieldHitCounts = new Map<IndexedField, number>()
  for (const token of tokens) {
    let matchedAny = false
    for (const field of entry.fields) {
      if (field.lower.includes(token.lower)) {
        matchedAny = true
        fieldHitCounts.set(field, (fieldHitCounts.get(field) ?? 0) + 1)
      }
    }
    if (!matchedAny) return null
  }

  let bestField: IndexedField | null = null
  let bestCount = -1
  for (const [field, count] of fieldHitCounts.entries()) {
    if (
      bestField === null ||
      count > bestCount ||
      (count === bestCount && FIELD_PRIORITY[field.field] < FIELD_PRIORITY[bestField.field])
    ) {
      bestField = field
      bestCount = count
    }
  }

  return bestField
}

function isSideChat(session: Pick<Session, 'tags'>): boolean {
  return Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
}

/**
 * Zero-schema, memory-bounded cross-session full-text search service.
 *
 * - Reads private `%APPDATA%\patchbay\sessions\<id>\messages.json` directly
 * - Maintains an in-memory `sessionId + mtimeMs + fileSize` LRU index bounded by both
 *   session count (default 300) and total text bytes (default 20MB)
 * - Streams cold sessions past the LRU cap without evicting hot sessions, releasing
 *   memory immediately after matching
 * - Silently skips corrupted/unreadable files and excludes internal side-chat sessions by default
 */
export class SessionSearchService {
  private readonly maxCachedSessions: number
  private readonly maxCacheBytes: number
  private readonly maxFileBytes: number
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
  }

  getCacheStats(): SessionSearchCacheStats {
    return {
      sessionCount: this.cache.size,
      totalBytes: this.cachedBytes,
      maxSessions: this.maxCachedSessions,
      maxBytes: this.maxCacheBytes
    }
  }

  invalidateSession(sessionId: string): void {
    const existing = this.cache.get(sessionId)
    if (!existing) return
    this.cache.delete(sessionId)
    this.cachedBytes = Math.max(0, this.cachedBytes - existing.byteSize)
  }

  clearCache(): void {
    this.cache.clear()
    this.cachedBytes = 0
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
      this.invalidateSession(sessionId)
      return { status: 'corrupt' }
    }

    let stat: fs.Stats | undefined
    try {
      stat = fs.statSync(filePath, { throwIfNoEntry: false })
    } catch {
      this.invalidateSession(sessionId)
      return { status: 'corrupt' }
    }

    if (!stat) {
      this.invalidateSession(sessionId)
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
      this.invalidateSession(sessionId)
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
      this.invalidateSession(sessionId)
      return { status: 'corrupt' }
    }

    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        this.invalidateSession(sessionId)
        return { status: 'missing' }
      }
      this.invalidateSession(sessionId)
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
      this.invalidateSession(sessionId)
    }

    const loaded = await this.readAndIndexFileAsync(filePath, stat)
    if (loaded.status !== 'ok') {
      return loaded
    }

    return this.finalizeLoadedSessionEntries(sessionId, loaded, scanBudget)
  }

  private prepareSearchContext(input: SessionMessageSearchQuery): {
    rawQuery: string
    tokens: ReturnType<typeof parseSearchQueryTokens>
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
    const engineFilter =
      input.engine === 'agy' || input.engine === 'codex' ? input.engine : null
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

  private appendSessionMatches(
    session: Session,
    entries: IndexedMessageEntry[],
    tokens: ReturnType<typeof parseSearchQueryTokens>,
    limit: number,
    projectNameById: Map<string, string>,
    hits: SessionMessageSearchHit[],
    counters: { totalMatches: number; truncated: boolean }
  ): boolean {
    const projectName = projectNameById.get(session.projectId) ?? '未知项目'
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      const matchedField = matchEntryAgainstTokens(entry, tokens)
      if (!matchedField) continue

      counters.totalMatches += 1
      if (hits.length >= limit) {
        counters.truncated = true
        return false
      }

      const snippetInfo = buildSnippetWithHighlights(matchedField, tokens)
      hits.push({
        sessionId: session.id,
        projectId: session.projectId,
        projectName,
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
      })
    }
    return true
  }

  search(input: SessionMessageSearchQuery): SessionMessageSearchResult {
    const startedAt = Date.now()
    const ctx = this.prepareSearchContext(input)
    if (!ctx) {
      return {
        query: typeof input?.query === 'string' ? input.query.trim() : '',
        hits: [],
        totalMatches: 0,
        truncated: false,
        scannedSessions: 0,
        cacheHits: 0,
        streamedColdSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: Date.now() - startedAt
      }
    }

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
      durationMs: Date.now() - startedAt
    }
  }

  async searchAsync(input: SessionMessageSearchQuery): Promise<SessionMessageSearchResult> {
    const startedAt = Date.now()
    const ctx = this.prepareSearchContext(input)
    if (!ctx) {
      return {
        query: typeof input?.query === 'string' ? input.query.trim() : '',
        hits: [],
        totalMatches: 0,
        truncated: false,
        scannedSessions: 0,
        cacheHits: 0,
        streamedColdSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: Date.now() - startedAt
      }
    }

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
      durationMs: Date.now() - startedAt
    }
  }
}
