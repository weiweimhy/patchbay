import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  ChatMessage,
  RebuildSearchIndexResult,
  Session,
  SessionSearchEngineMode,
  SessionSearchIndexState,
  SessionSearchIndexStatus,
  SessionSearchMatchedField
} from '@shared/types'
import { runQuickCheckOnDatabase } from '../db/Database'
import type { PatchbayRepository } from '../db/repositories'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'
import { formatDiagnosticError, type DiagnosticLogger } from '../utils/DiagnosticLogger'

export const SESSION_SEARCH_MAX_FILE_BYTES = 32 * 1024 * 1024
export const SESSION_SEARCH_MAX_QUERY_LENGTH = 500
export const SESSION_SEARCH_MAX_TOKENS = 16

export const FTS_INDEX_SCHEMA_VERSION = '1'
export const FTS_INDEX_TOKENIZER_SIGNATURE = 'trigram-ci-v1'
export const DEFAULT_FTS_DIRTY_DEBOUNCE_MS = 300
export const DEFAULT_FTS_RECONCILE_DELAY_MS = 2_000
export const DEFAULT_FTS_BATCH_SESSIONS = 10
export const DEFAULT_FTS_BATCH_BUDGET_MS = 40
export const DEFAULT_FTS_BATCH_YIELD_MS = 25
export const DEFAULT_FTS_SYNC_FLUSH_LIMIT = 16
export const DEFAULT_FTS_SYNC_FLUSH_BUDGET_MS = 80
export const DEFAULT_FTS_MAX_CORRUPT_RECOVERIES = 2

const SNIPPET_WINDOW_CHARS = 160
const SNIPPET_LEAD_CHARS = 48
const ENTRY_BASE_OVERHEAD_BYTES = 128
const SHORT_TOKEN_BATCH_SESSIONS = 50
const MAX_SQL_IN_CLAUSE_IDS = 400
const CORRUPT_WARN_THROTTLE_MS = 5_000
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const

const DATA_URI_BASE64_RE = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=\r\n]{48,}/g
const RAW_LARGE_BASE64_RE = /[A-Za-z0-9+/]{512,}={0,2}/g

export interface IndexedField {
  field: SessionSearchMatchedField
  text: string
  lower: string
}

export interface IndexedMessageEntry {
  messageIndex: number
  messageId: string
  role: ChatMessage['role']
  timestamp: number
  fields: IndexedField[]
  byteSize: number
}

export interface ParsedSearchToken {
  text: string
  lower: string
  exactPhrase: boolean
}

export interface SearchDocRow {
  doc_id: number
  session_id: string
  message_index: number
  message_id: string
  role: string
  timestamp: number
  content_text: string
  tool_calls_text: string
  steps_text: string
  thinking_text: string
}

export interface FtsHealthCheckResult {
  ok: boolean
  state: SessionSearchIndexState
  sqliteVersion: string | null
  fts5Available: boolean
  quickCheckOk: boolean
  ftsIntegrityOk: boolean
  details: string[]
  corruptRecoveryCount: number
  degradedReason: string | null
}

export interface FtsQueryCandidateResult {
  engineMode: Extract<SessionSearchEngineMode, 'fts5' | 'fts5-hybrid'>
  matchedRows: SearchDocRow[]
  indexedSessionCount: number
  corruptSessionCount: number
  unindexedSessions: Session[]
}

export interface SessionFtsIndexServiceOptions {
  /** Overrides `paths.searchIndexDbPath` (ignored when `inMemory` is true). */
  dbPath?: string
  /** Uses an isolated `:memory:` SQLite connection (tests only). */
  inMemory?: boolean
  maxFileBytes?: number
  dirtyDebounceMs?: number
  reconcileInitialDelayMs?: number
  reconcileBatchSize?: number
  reconcileBatchBudgetMs?: number
  reconcileYieldMs?: number
  syncFlushLimit?: number
  syncFlushBudgetMs?: number
  maxCorruptRecoveries?: number
  /** Optional busy check (e.g. active agent turn) to yield background reconcile slices. */
  isBusy?: () => boolean
  diagnostics?: DiagnosticLogger
  now?: () => number
}

const FIELD_PRIORITY: Record<SessionSearchMatchedField, number> = {
  content: 0,
  toolCalls: 1,
  steps: 2,
  thinking: 3
}

function sleepAsync(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function normalizeSearchableText(raw: string): string {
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

export function extractMessageFields(msg: ChatMessage): IndexedField[] {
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

export function buildIndexedEntries(messages: ChatMessage[]): {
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

export function rowToIndexedMessageEntry(row: SearchDocRow): IndexedMessageEntry {
  const fields: IndexedField[] = []
  if (row.content_text) {
    fields.push({ field: 'content', text: row.content_text, lower: row.content_text.toLowerCase() })
  }
  if (row.tool_calls_text) {
    fields.push({
      field: 'toolCalls',
      text: row.tool_calls_text,
      lower: row.tool_calls_text.toLowerCase()
    })
  }
  if (row.steps_text) {
    fields.push({ field: 'steps', text: row.steps_text, lower: row.steps_text.toLowerCase() })
  }
  if (row.thinking_text) {
    fields.push({
      field: 'thinking',
      text: row.thinking_text,
      lower: row.thinking_text.toLowerCase()
    })
  }
  const role: ChatMessage['role'] =
    row.role === 'user' ||
    row.role === 'assistant' ||
    row.role === 'system' ||
    row.role === 'checkpoint'
      ? row.role
      : 'assistant'

  return {
    messageIndex: row.message_index,
    messageId: row.message_id,
    role,
    timestamp: row.timestamp,
    fields,
    byteSize: 0
  }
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

export function buildSnippetWithHighlights(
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
    const fallback =
      text.length > SNIPPET_WINDOW_CHARS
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

export function matchEntryAgainstTokens(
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

export function unicodeCharLength(value: string): number {
  return Array.from(value).length
}

/**
 * Escapes a single literal search token into an FTS5 double-quoted string so
 * FTS5 operators (`NEAR`, `NOT`, `OR`, `:`, `*`, `-`, `^`, etc.) are always
 * treated as plain literal characters.
 */
export function escapeFts5TrigramToken(raw: string): string {
  const cleaned = raw.replace(/\0/g, '')
  return `"${cleaned.replace(/"/g, '""')}"`
}

export function buildFts5TrigramMatchExpr(tokens: readonly ParsedSearchToken[]): string | null {
  const parts: string[] = []
  for (const token of tokens) {
    const cleaned = token.lower.replace(/\0/g, '')
    if (unicodeCharLength(cleaned) >= 3) {
      parts.push(escapeFts5TrigramToken(cleaned))
    }
  }
  return parts.length > 0 ? parts.join(' ') : null
}

export function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function isSideChat(session: Pick<Session, 'tags'>): boolean {
  return Array.isArray(session.tags) && session.tags.includes(SIDE_CHAT_INTERNAL_TAG)
}

function decodeSessionMessagesBuffer(
  rawBuf: Buffer
): { status: 'corrupt' } | { status: 'ok'; messages: ChatMessage[] } {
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
  return { status: 'ok', messages: parsed as ChatMessage[] }
}

function isTransientFsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

function isSqliteCorruptionOrIoError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  if (
    code === 'SQLITE_CORRUPT' ||
    code.startsWith('SQLITE_CORRUPT_') ||
    code === 'SQLITE_NOTADB' ||
    code === 'SQLITE_IOERR' ||
    code.startsWith('SQLITE_IOERR_') ||
    code === 'SQLITE_FULL' ||
    code === 'SQLITE_CANTOPEN' ||
    code.startsWith('SQLITE_CANTOPEN_') ||
    code === 'SQLITE_READONLY' ||
    code.startsWith('SQLITE_READONLY_') ||
    code === 'SQLITE_NOLFS' ||
    code === 'SQLITE_PROTOCOL'
  ) {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /malformed|not a database|corrupt|disk i\/o|integrity-check|schema_version|tokenizer mismatch|quick_check|unable to open|database is full|readonly database/i.test(
    msg
  )
}

function removeDbAndSidecars(dbPath: string): void {
  const targets = [dbPath, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`)]
  for (const filePath of targets) {
    try {
      fs.rmSync(filePath, { force: true })
    } catch {
      // Ignore cleanup errors (e.g. absent file or read-only directory handled by caller)
    }
  }
}

function readDbSizeBytes(dbPath: string | null): number {
  if (!dbPath) return 0
  let total = 0
  for (const suffix of ['', '-wal', '-shm'] as const) {
    try {
      const stat = fs.statSync(`${dbPath}${suffix}`, { throwIfNoEntry: false })
      if (stat && stat.isFile()) {
        total += stat.size
      }
    } catch {
      // ignore stat errors
    }
  }
  return total
}

interface ExtractedDocInsertRow {
  sessionId: string
  messageIndex: number
  messageId: string
  role: ChatMessage['role']
  timestamp: number
  contentText: string
  toolCallsText: string
  stepsText: string
  thinkingText: string
}

function extractDocRowsForSession(
  sessionId: string,
  messages: ChatMessage[]
): ExtractedDocInsertRow[] {
  const built = buildIndexedEntries(messages)
  const rows: ExtractedDocInsertRow[] = []
  for (const entry of built.entries) {
    let contentText = ''
    let toolCallsText = ''
    let stepsText = ''
    let thinkingText = ''
    for (const f of entry.fields) {
      if (f.field === 'content') contentText = f.text
      else if (f.field === 'toolCalls') toolCallsText = f.text
      else if (f.field === 'steps') stepsText = f.text
      else if (f.field === 'thinking') thinkingText = f.text
    }
    rows.push({
      sessionId,
      messageIndex: entry.messageIndex,
      messageId: entry.messageId,
      role: entry.role,
      timestamp: entry.timestamp,
      contentText,
      toolCallsText,
      stepsText,
      thinkingText
    })
  }
  return rows
}

/**
 * Isolated persistent SQLite FTS5 (`trigram case_sensitive 0`) full-text search index
 * stored in `%APPDATA%\patchbay\search-index.db` (never touches `patchbay.db` or user repos).
 *
 * - Supports hybrid query planning: `>= 3`-char tokens via FTS5 `trigram`, `< 3`-char queries via
 *   parameterized `LIKE` on `session_search_docs`
 * - Incremental debounced updates via `markSessionDirty(sessionId)`
 * - Chunked background reconciliation yielding the event loop between slices
 * - Automatic corruption detection, file deletion, throttled self-heal rebuild, and transparent
 *   `degraded-memory` fallback signal so searches never throw
 */
export class SessionFtsIndexService {
  private readonly dbPath: string | null
  private readonly inMemory: boolean
  private readonly maxFileBytes: number
  private readonly dirtyDebounceMs: number
  private readonly reconcileInitialDelayMs: number
  private readonly reconcileBatchSize: number
  private readonly reconcileBatchBudgetMs: number
  private readonly reconcileYieldMs: number
  private readonly syncFlushLimit: number
  private readonly syncFlushBudgetMs: number
  private readonly maxCorruptRecoveries: number
  private readonly isBusy?: () => boolean
  private readonly diagnostics?: DiagnosticLogger
  private readonly nowFn: () => number

  private db: Database.Database | null = null
  private state: SessionSearchIndexState = 'ready'
  private sqliteVersion: string | null = null
  private fts5Available = false
  private degradedReason: string | null = null
  private corruptRecoveryCount = 0
  private lastCorruptWarnAt = 0
  private lastReconcileAt: number | null = null
  private rebuilding = false
  private disposed = false
  private walCheckpointCount = 0
  private writesSinceLastCheckpoint = 0

  private readonly dirtyVersionBySession = new Map<string, number>()
  private dirtyVersionSeq = 0
  private readonly sessionOpVersionBySession = new Map<string, number>()
  private sessionOpSeq = 0
  private dirtyTimer: NodeJS.Timeout | null = null
  private reconcileTimer: NodeJS.Timeout | null = null
  private recoveryTimer: NodeJS.Timeout | null = null
  private activeFlushPromise: Promise<number> | null = null
  private activeReconcilePromise: Promise<RebuildSearchIndexResult> | null = null
  private reconcileGeneration = 0

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly repo: Pick<PatchbayRepository, 'listSessions'>,
    options?: SessionFtsIndexServiceOptions
  ) {
    this.inMemory = options?.inMemory === true
    this.dbPath = this.inMemory ? null : path.resolve(options?.dbPath ?? paths.searchIndexDbPath)
    this.maxFileBytes = Math.max(1024, Math.floor(options?.maxFileBytes ?? SESSION_SEARCH_MAX_FILE_BYTES))
    this.dirtyDebounceMs = Math.max(0, Math.floor(options?.dirtyDebounceMs ?? DEFAULT_FTS_DIRTY_DEBOUNCE_MS))
    this.reconcileInitialDelayMs = Math.max(
      0,
      Math.floor(options?.reconcileInitialDelayMs ?? DEFAULT_FTS_RECONCILE_DELAY_MS)
    )
    this.reconcileBatchSize = Math.max(
      1,
      Math.floor(options?.reconcileBatchSize ?? DEFAULT_FTS_BATCH_SESSIONS)
    )
    this.reconcileBatchBudgetMs = Math.max(
      5,
      Math.floor(options?.reconcileBatchBudgetMs ?? DEFAULT_FTS_BATCH_BUDGET_MS)
    )
    this.reconcileYieldMs = Math.max(0, Math.floor(options?.reconcileYieldMs ?? DEFAULT_FTS_BATCH_YIELD_MS))
    this.syncFlushLimit = Math.max(1, Math.floor(options?.syncFlushLimit ?? DEFAULT_FTS_SYNC_FLUSH_LIMIT))
    this.syncFlushBudgetMs = Math.max(
      5,
      Math.floor(options?.syncFlushBudgetMs ?? DEFAULT_FTS_SYNC_FLUSH_BUDGET_MS)
    )
    this.maxCorruptRecoveries = Math.max(
      0,
      Math.floor(options?.maxCorruptRecoveries ?? DEFAULT_FTS_MAX_CORRUPT_RECOVERIES)
    )
    this.isBusy = options?.isBusy
    this.diagnostics = options?.diagnostics
    this.nowFn = options?.now ?? (() => Date.now())
  }

  getDbPath(): string | null {
    return this.dbPath
  }

  isDegraded(): boolean {
    return this.state === 'degraded-memory'
  }

  private closeDbQuietly(): void {
    if (!this.db) return
    try {
      this.db.close()
    } catch {
      // ignore close errors on damaged handles
    } finally {
      this.db = null
    }
  }

  private emitCorruptWarn(context: string, err: unknown): void {
    if (!this.diagnostics) return
    const now = this.nowFn()
    if (this.lastCorruptWarnAt > 0 && now - this.lastCorruptWarnAt < CORRUPT_WARN_THROTTLE_MS) {
      this.diagnostics.debugThrottled(
        'search.fts5.corrupt-fallback',
        { context, attempt: this.corruptRecoveryCount, ...formatDiagnosticError(err) },
        { throttleKey: `fts5-corrupt:${context}`, windowMs: CORRUPT_WARN_THROTTLE_MS }
      )
      return
    }
    this.lastCorruptWarnAt = now
    this.diagnostics.warn('search.fts5.corrupt-fallback', {
      context,
      attempt: this.corruptRecoveryCount,
      maxAttempts: this.maxCorruptRecoveries,
      ...formatDiagnosticError(err)
    })
  }

  private readStateKey(db: Database.Database, key: string): string | null {
    const row = db
      .prepare('SELECT value FROM fts_index_state WHERE key = ?')
      .get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  private writeStateKey(db: Database.Database, key: string, value: string): void {
    db.prepare(
      'INSERT INTO fts_index_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, value)
  }

  private initializeSchema(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fts_index_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_search_meta (
        session_id TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL,
        file_size INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        corrupt_skipped INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS session_search_docs (
        doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        content_text TEXT NOT NULL DEFAULT '',
        tool_calls_text TEXT NOT NULL DEFAULT '',
        steps_text TEXT NOT NULL DEFAULT '',
        thinking_text TEXT NOT NULL DEFAULT '',
        UNIQUE(session_id, message_index)
      );

      CREATE INDEX IF NOT EXISTS idx_ssd_session_msg
        ON session_search_docs(session_id, message_index DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
        content_text,
        tool_calls_text,
        steps_text,
        thinking_text,
        content='session_search_docs',
        content_rowid='doc_id',
        tokenize='trigram case_sensitive 0'
      );

      CREATE TRIGGER IF NOT EXISTS trg_ssd_ai AFTER INSERT ON session_search_docs BEGIN
        INSERT INTO session_search_fts(rowid, content_text, tool_calls_text, steps_text, thinking_text)
        VALUES (new.doc_id, new.content_text, new.tool_calls_text, new.steps_text, new.thinking_text);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_ssd_ad AFTER DELETE ON session_search_docs BEGIN
        INSERT INTO session_search_fts(session_search_fts, rowid, content_text, tool_calls_text, steps_text, thinking_text)
        VALUES ('delete', old.doc_id, old.content_text, old.tool_calls_text, old.steps_text, old.thinking_text);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_ssd_au AFTER UPDATE ON session_search_docs BEGIN
        INSERT INTO session_search_fts(session_search_fts, rowid, content_text, tool_calls_text, steps_text, thinking_text)
        VALUES ('delete', old.doc_id, old.content_text, old.tool_calls_text, old.steps_text, old.thinking_text);
        INSERT INTO session_search_fts(rowid, content_text, tool_calls_text, steps_text, thinking_text)
        VALUES (new.doc_id, new.content_text, new.tool_calls_text, new.steps_text, new.thinking_text);
      END;
    `)

    this.writeStateKey(db, 'schema_version', FTS_INDEX_SCHEMA_VERSION)
    this.writeStateKey(db, 'tokenizer', FTS_INDEX_TOKENIZER_SIGNATURE)
    this.writeStateKey(db, 'corrupt_recovery_count', String(this.corruptRecoveryCount))
  }

  private openFreshConnection(): Database.Database {
    const target = this.inMemory ? ':memory:' : this.dbPath!
    if (!this.inMemory && this.dbPath) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    }
    const db = new Database(target)
    try {
      db.pragma('busy_timeout = 3000')
      if (!this.inMemory) {
        db.pragma('journal_mode = WAL')
        db.pragma('synchronous = NORMAL')
      }
      db.pragma('temp_store = MEMORY')

      const verRow = db.prepare('SELECT sqlite_version() AS version').get() as { version?: string } | undefined
      this.sqliteVersion = verRow?.version ?? null

      // Verify structural integrity of any pre-existing database file before trusting it
      const qc = runQuickCheckOnDatabase(db)
      if (!qc.ok) {
        throw new Error(`PRAGMA quick_check failed: ${qc.details.join('; ')}`)
      }

      const existingTables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
      )

      if (existingTables.has('fts_index_state')) {
        const schemaVersion = this.readStateKey(db, 'schema_version')
        const tokenizer = this.readStateKey(db, 'tokenizer')
        if (
          (schemaVersion !== null && schemaVersion !== FTS_INDEX_SCHEMA_VERSION) ||
          (tokenizer !== null && tokenizer !== FTS_INDEX_TOKENIZER_SIGNATURE)
        ) {
          throw new Error(
            `FTS5 schema_version/tokenizer mismatch: got (${schemaVersion ?? 'null'}, ${tokenizer ?? 'null'})`
          )
        }
        const persistedLastReconcile = this.readStateKey(db, 'last_full_reconcile_at')
        if (persistedLastReconcile) {
          const parsed = Number(persistedLastReconcile)
          if (Number.isFinite(parsed) && parsed > 0) {
            this.lastReconcileAt = parsed
          }
        }
        const persistedRecoveryCount = this.readStateKey(db, 'corrupt_recovery_count')
        if (persistedRecoveryCount && this.corruptRecoveryCount === 0) {
          const parsed = Number(persistedRecoveryCount)
          if (Number.isFinite(parsed) && parsed > 0) {
            this.corruptRecoveryCount = Math.floor(parsed)
          }
        }
      }

      if (existingTables.has('session_search_fts')) {
        db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES ('integrity-check')")
      }

      this.initializeSchema(db)
      this.fts5Available = true
      return db
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close failure
      }
      throw err
    }
  }

  private handleDatabaseFailure(err: unknown, context: string, allowAutoRecovery = true): void {
    this.closeDbQuietly()
    this.state = 'degraded-memory'
    this.degradedReason = err instanceof Error ? err.message : String(err)
    this.emitCorruptWarn(context, err)

    if (!allowAutoRecovery || this.disposed) {
      return
    }
    if (this.corruptRecoveryCount >= this.maxCorruptRecoveries) {
      return
    }

    this.corruptRecoveryCount += 1
    if (!this.inMemory && this.dbPath) {
      removeDbAndSidecars(this.dbPath)
    }

    // Schedule an asynchronous self-heal rebuild even if corruption occurred while a
    // background reconcile was active; wait for any in-flight task to unwind first.
    if (!this.recoveryTimer) {
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = null
        if (this.disposed) return
        void (async () => {
          if (this.activeReconcilePromise) {
            await this.activeReconcilePromise.catch(() => {})
          }
          if (this.activeFlushPromise) {
            await this.activeFlushPromise.catch(() => {})
          }
          if (this.disposed) return
          if (this.state !== 'degraded-memory' && this.db) return
          await this.runReconcileInternal({
            forceFull: true,
            allowRetryFromDegraded: true
          }).catch(() => {})
        })()
      }, 0)
      this.recoveryTimer.unref?.()
    }
  }

  private ensureOpen(): Database.Database | null {
    if (this.disposed) return null
    if (this.db) return this.db
    if (this.state === 'degraded-memory') return null

    try {
      this.db = this.openFreshConnection()
      this.state = this.rebuilding ? 'indexing' : 'ready'
      this.degradedReason = null
      return this.db
    } catch (err) {
      this.handleDatabaseFailure(err, 'open', true)
      return null
    }
  }

  private countNonSideChatSessions(): number {
    try {
      return this.repo.listSessions().filter((s) => !isSideChat(s)).length
    } catch {
      return 0
    }
  }

  getStatus(): SessionSearchIndexStatus {
    const db = this.ensureOpen()
    let indexedSessions = 0
    let indexedMessages = 0
    let lastReconcileAt = this.lastReconcileAt

    if (db) {
      try {
        const metaRow = db
          .prepare(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(message_count), 0) AS msgs FROM session_search_meta WHERE corrupt_skipped = 0'
          )
          .get() as { cnt: number; msgs: number } | undefined
        indexedSessions = metaRow?.cnt ?? 0
        indexedMessages = metaRow?.msgs ?? 0
        const persistedLast = this.readStateKey(db, 'last_full_reconcile_at')
        if (persistedLast) {
          const parsed = Number(persistedLast)
          if (Number.isFinite(parsed) && parsed > 0) {
            lastReconcileAt = parsed
            this.lastReconcileAt = parsed
          }
        }
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'getStatus', true)
        }
      }
    }

    const effectiveState: SessionSearchIndexState = this.disposed
      ? 'disabled'
      : this.state === 'degraded-memory'
        ? 'degraded-memory'
        : this.rebuilding
          ? 'indexing'
          : 'ready'

    return {
      state: effectiveState,
      engine: effectiveState === 'degraded-memory' || effectiveState === 'disabled'
        ? 'memory-fallback'
        : 'fts5',
      dbPath: this.dbPath,
      sqliteVersion: this.sqliteVersion,
      fts5Available: this.fts5Available,
      tokenizer: FTS_INDEX_TOKENIZER_SIGNATURE,
      schemaVersion: FTS_INDEX_SCHEMA_VERSION,
      indexedSessions,
      indexedMessages,
      totalSessions: this.countNonSideChatSessions(),
      pendingDirtySessions: this.dirtyVersionBySession.size,
      dbSizeBytes: readDbSizeBytes(this.dbPath),
      lastReconcileAt,
      rebuilding: this.rebuilding,
      corruptRecoveryCount: this.corruptRecoveryCount,
      degradedReason: this.degradedReason
    }
  }

  checkHealth(): FtsHealthCheckResult {
    const db = this.ensureOpen()
    if (!db) {
      return {
        ok: false,
        state: this.disposed ? 'disabled' : this.state,
        sqliteVersion: this.sqliteVersion,
        fts5Available: this.fts5Available,
        quickCheckOk: false,
        ftsIntegrityOk: false,
        details: [this.degradedReason ?? 'FTS5 index is unavailable'],
        corruptRecoveryCount: this.corruptRecoveryCount,
        degradedReason: this.degradedReason
      }
    }

    const details: string[] = []
    const qc = runQuickCheckOnDatabase(db)
    if (!qc.ok) {
      details.push(...qc.details)
    }

    let ftsIntegrityOk = false
    try {
      db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES ('integrity-check')")
      ftsIntegrityOk = true
    } catch (err) {
      details.push(err instanceof Error ? err.message : String(err))
    }

    const ok = qc.ok && ftsIntegrityOk
    if (!ok) {
      this.handleDatabaseFailure(
        new Error(`FTS5 health check failed: ${details.join('; ')}`),
        'checkHealth',
        true
      )
    }

    return {
      ok,
      state: this.state,
      sqliteVersion: this.sqliteVersion,
      fts5Available: this.fts5Available,
      quickCheckOk: qc.ok,
      ftsIntegrityOk,
      details,
      corruptRecoveryCount: this.corruptRecoveryCount,
      degradedReason: this.degradedReason
    }
  }

  private bumpSessionOpVersion(sessionId: string): number {
    const next = ++this.sessionOpSeq
    this.sessionOpVersionBySession.set(sessionId, next)
    return next
  }

  private ensureSessionDirty(sessionId: string): number {
    const existing = this.dirtyVersionBySession.get(sessionId)
    if (existing !== undefined) return existing
    const next = ++this.dirtyVersionSeq
    this.dirtyVersionBySession.set(sessionId, next)
    return next
  }

  private clearDirtyIfVersionUnchanged(
    sessionId: string,
    capturedVersion: number | undefined
  ): void {
    if (capturedVersion === undefined) return
    if (this.dirtyVersionBySession.get(sessionId) === capturedVersion) {
      this.dirtyVersionBySession.delete(sessionId)
    }
  }

  private scheduleDirtyFlushTimer(delayMs = this.dirtyDebounceMs): void {
    if (this.disposed) return
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer)
      this.dirtyTimer = null
    }
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null
      void this.flushDirtySessionsAsync().catch(() => {})
    }, Math.max(0, Math.floor(delayMs)))
    this.dirtyTimer.unref?.()
  }

  /**
   * Marks a session as dirty after `messages.json` was written and schedules
   * a debounced incremental re-index.
   */
  markSessionDirty(sessionId: string): void {
    if (this.disposed || !sessionId) return
    this.bumpSessionOpVersion(sessionId)
    this.dirtyVersionBySession.set(sessionId, ++this.dirtyVersionSeq)
    this.scheduleDirtyFlushTimer(this.dirtyDebounceMs)
  }

  flushDirtySessionsAsync(): Promise<number> {
    if (this.disposed || this.dirtyVersionBySession.size === 0) return Promise.resolve(0)
    // Defer debounced flushes while a background reconcile/rebuild is active so the two paths
    // never bump `sessionOpVersionBySession` against each other into `superseded` thrashing.
    // `runReconcileInternal` schedules a follow-up dirty flush immediately upon completion.
    if (this.rebuilding) return Promise.resolve(0)
    if (this.activeFlushPromise) {
      return this.activeFlushPromise
    }

    let finished = false
    let taskRef: Promise<number> | null = null
    const task = (async (): Promise<number> => {
      try {
        const db = this.ensureOpen()
        if (!db) return 0

        let processed = 0
        const deferredVersionBySession = new Map<string, number>()

        while (!this.disposed && this.dirtyVersionBySession.size > 0) {
          const flushGen = this.reconcileGeneration
          const batch: string[] = []
          for (const [id, ver] of this.dirtyVersionBySession) {
            if (deferredVersionBySession.get(id) === ver) continue
            batch.push(id)
            if (batch.length >= this.reconcileBatchSize) break
          }
          if (batch.length === 0) break

          const sliceStarted = this.nowFn()
          for (const sessionId of batch) {
            if (this.disposed || flushGen !== this.reconcileGeneration) return processed
            const outcome = await this.indexSessionAsync(sessionId, true, flushGen)
            if (outcome.status === 'db-error' || outcome.status === 'cancelled') {
              return processed
            }
            if (outcome.status === 'superseded') {
              deferredVersionBySession.delete(sessionId)
              continue
            }
            if (outcome.status === 'transient-error') {
              const curVer = this.dirtyVersionBySession.get(sessionId)
              if (curVer !== undefined) {
                deferredVersionBySession.set(sessionId, curVer)
              }
            } else {
              deferredVersionBySession.delete(sessionId)
              processed += 1
            }
            if (this.nowFn() - sliceStarted >= this.reconcileBatchBudgetMs) break
          }

          if (this.dirtyVersionBySession.size > 0 && this.reconcileYieldMs > 0) {
            await sleepAsync(this.reconcileYieldMs)
          }
        }

        if (deferredVersionBySession.size > 0 && !this.disposed && !this.dirtyTimer) {
          this.scheduleDirtyFlushTimer(Math.max(100, this.dirtyDebounceMs))
        }
        if (processed > 0) {
          this.writesSinceLastCheckpoint += processed
          if (this.writesSinceLastCheckpoint >= 32 && !this.disposed) {
            this.checkpointWal('PASSIVE')
          }
        }
        return processed
      } finally {
        finished = true
        if (taskRef && this.activeFlushPromise === taskRef) {
          this.activeFlushPromise = null
        }
      }
    })()

    taskRef = task
    if (!finished) {
      this.activeFlushPromise = task
    }
    return task
  }

  deleteSession(sessionId: string): void {
    this.bumpSessionOpVersion(sessionId)
    this.dirtyVersionBySession.delete(sessionId)
    const db = this.db
    if (!db || this.disposed) return
    try {
      const tx = db.transaction((id: string) => {
        db.prepare('DELETE FROM session_search_docs WHERE session_id = ?').run(id)
        db.prepare('DELETE FROM session_search_meta WHERE session_id = ?').run(id)
      })
      tx(sessionId)
    } catch (err) {
      if (isSqliteCorruptionOrIoError(err)) {
        this.handleDatabaseFailure(err, 'deleteSession', true)
      }
    }
  }

  /**
   * Clears all persisted index rows (e.g. after backup restore) and schedules
   * a fresh background reconciliation without touching `patchbay.db`.
   */
  resetForReconcile(scheduleReconcile = true): void {
    this.cancelPendingTimers()
    this.reconcileGeneration += 1
    this.dirtyVersionBySession.clear()
    this.sessionOpVersionBySession.clear()

    const db = this.ensureOpen()
    if (db) {
      try {
        const tx = db.transaction(() => {
          db.prepare('DELETE FROM session_search_docs').run()
          db.prepare('DELETE FROM session_search_meta').run()
          db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES ('rebuild')")
          db.prepare("DELETE FROM fts_index_state WHERE key = 'last_full_reconcile_at'").run()
        })
        tx()
        this.lastReconcileAt = null
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'resetForReconcile', true)
        }
      }
    }

    if (scheduleReconcile && !this.disposed) {
      this.scheduleBackgroundReconcile(this.reconcileInitialDelayMs)
    }
  }

  scheduleBackgroundReconcile(delayMs?: number): void {
    if (this.disposed || this.rebuilding || this.reconcileTimer) return
    if (this.state === 'degraded-memory' && this.corruptRecoveryCount >= this.maxCorruptRecoveries) {
      return
    }
    const waitMs = Math.max(0, Math.floor(delayMs ?? this.reconcileInitialDelayMs))
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null
      if (this.disposed) return
      void this.runReconcileInternal({ forceFull: false, allowRetryFromDegraded: false }).catch(
        () => {}
      )
    }, waitMs)
    this.reconcileTimer.unref?.()
  }

  async rebuildIndexAsync(): Promise<RebuildSearchIndexResult> {
    this.cancelPendingTimers()
    this.reconcileGeneration += 1
    // Manual rebuild explicitly resets the automatic recovery circuit breaker.
    this.corruptRecoveryCount = 0
    return this.runReconcileInternal({ forceFull: true, allowRetryFromDegraded: true })
  }

  async waitForIdle(): Promise<void> {
    if (this.activeReconcilePromise) {
      await this.activeReconcilePromise.catch(() => {})
    }
    if (this.activeFlushPromise) {
      await this.activeFlushPromise.catch(() => {})
    }
  }

  private cancelPendingTimers(): void {
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer)
      this.dirtyTimer = null
    }
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer)
      this.reconcileTimer = null
    }
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer)
      this.recoveryTimer = null
    }
  }

  private async runReconcileInternal(opts: {
    forceFull: boolean
    allowRetryFromDegraded: boolean
  }): Promise<RebuildSearchIndexResult> {
    if (this.disposed) {
      return {
        ok: false,
        indexedSessions: 0,
        indexedMessages: 0,
        removedOrphanSessions: 0,
        skippedCorruptSessions: 0,
        durationMs: 0,
        status: this.getStatus(),
        error: 'SessionFtsIndexService is disposed'
      }
    }

    if (this.activeReconcilePromise && !opts.forceFull) {
      return this.activeReconcilePromise
    }

    const gen = ++this.reconcileGeneration
    const prevReconcile = this.activeReconcilePromise
    const prevFlush = this.activeFlushPromise

    let finished = false
    let taskRef: Promise<RebuildSearchIndexResult> | null = null
    const task = (async (): Promise<RebuildSearchIndexResult> => {
      const startedAt = this.nowFn()
      if (prevReconcile) {
        await prevReconcile.catch(() => {})
      }
      if (prevFlush) {
        await prevFlush.catch(() => {})
      }
      if (this.disposed || gen !== this.reconcileGeneration) {
        return {
          ok: false,
          indexedSessions: 0,
          indexedMessages: 0,
          removedOrphanSessions: 0,
          skippedCorruptSessions: 0,
          durationMs: Math.max(0, this.nowFn() - startedAt),
          status: this.getStatus(),
          error: 'Reconcile cancelled'
        }
      }

      this.rebuilding = true
      if (this.state !== 'degraded-memory') {
        this.state = 'indexing'
      }

      let indexedSessions = 0
      let indexedMessages = 0
      let removedOrphanSessions = 0
      let skippedCorruptSessions = 0

      try {
        if (opts.allowRetryFromDegraded && (this.state === 'degraded-memory' || !this.db)) {
          this.closeDbQuietly()
          if (!this.inMemory && this.dbPath && this.state === 'degraded-memory') {
            removeDbAndSidecars(this.dbPath)
          }
          try {
            this.db = this.openFreshConnection()
            this.state = 'indexing'
            this.degradedReason = null
          } catch (err) {
            this.rebuilding = false
            this.handleDatabaseFailure(err, 'rebuild-open', false)
            return {
              ok: false,
              indexedSessions: 0,
              indexedMessages: 0,
              removedOrphanSessions: 0,
              skippedCorruptSessions: 0,
              durationMs: Math.max(0, this.nowFn() - startedAt),
              status: this.getStatus(),
              error: err instanceof Error ? err.message : String(err)
            }
          }
        }

        const db = this.ensureOpen()
        if (!db) {
          this.rebuilding = false
          return {
            ok: false,
            indexedSessions: 0,
            indexedMessages: 0,
            removedOrphanSessions: 0,
            skippedCorruptSessions: 0,
            durationMs: Math.max(0, this.nowFn() - startedAt),
            status: this.getStatus(),
            error: this.degradedReason ?? 'FTS5 database unavailable'
          }
        }

        if (opts.forceFull) {
          const resetTx = db.transaction(() => {
            db.prepare('DELETE FROM session_search_docs').run()
            db.prepare('DELETE FROM session_search_meta').run()
            db.exec("INSERT INTO session_search_fts(session_search_fts) VALUES ('rebuild')")
          })
          resetTx()
          this.dirtyVersionBySession.clear()
    this.sessionOpVersionBySession.clear()
        }

        const allSessions = this.repo.listSessions()
        const validSessionIds = new Set(allSessions.map((s) => s.id))

        // Remove orphaned session records not present in the main SQLite repository
        const existingMetaRows = db
          .prepare('SELECT session_id FROM session_search_meta')
          .all() as Array<{ session_id: string }>
        const orphanIds = existingMetaRows
          .map((row) => row.session_id)
          .filter((id) => !validSessionIds.has(id))

        if (orphanIds.length > 0) {
          const delDocs = db.prepare('DELETE FROM session_search_docs WHERE session_id = ?')
          const delMeta = db.prepare('DELETE FROM session_search_meta WHERE session_id = ?')
          const purgeTx = db.transaction((ids: string[]) => {
            for (const id of ids) {
              delDocs.run(id)
              delMeta.run(id)
            }
          })
          purgeTx(orphanIds)
          removedOrphanSessions = orphanIds.length
        }

        // Prioritize non-side-chat sessions sorted by recency
        const targets = allSessions
          .filter((s) => !isSideChat(s))
          .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.createdAt - a.createdAt)

        let idx = 0
        let sawTransientLock = false
        while (idx < targets.length) {
          if (this.disposed || gen !== this.reconcileGeneration) {
            return {
              ok: false,
              indexedSessions,
              indexedMessages,
              removedOrphanSessions,
              skippedCorruptSessions,
              durationMs: Math.max(0, this.nowFn() - startedAt),
              status: this.getStatus(),
              error: 'Reconcile cancelled'
            }
          }

          if (!opts.forceFull && this.isBusy?.()) {
            await sleepAsync(Math.max(25, this.reconcileYieldMs * 2))
            continue
          }

          const sliceStarted = this.nowFn()
          let sliceCount = 0

          while (idx < targets.length && sliceCount < this.reconcileBatchSize) {
            if (this.disposed || gen !== this.reconcileGeneration) break
            const sess = targets[idx++]!
            const outcome = await this.indexSessionAsync(sess.id, opts.forceFull, gen)
            if (outcome.status === 'cancelled') {
              break
            }
            if (outcome.status === 'superseded') {
              sliceCount += 1
              continue
            }
            if (outcome.status === 'db-error') {
              if (gen === this.reconcileGeneration) {
                this.rebuilding = false
              }
              return {
                ok: false,
                indexedSessions,
                indexedMessages,
                removedOrphanSessions,
                skippedCorruptSessions,
                durationMs: Math.max(0, this.nowFn() - startedAt),
                status: this.getStatus(),
                error: this.degradedReason ?? 'FTS5 write error during reconcile'
              }
            }
            if (outcome.status === 'indexed' || outcome.status === 'unchanged') {
              indexedSessions += 1
              indexedMessages += outcome.messageCount
            } else if (outcome.status === 'corrupt') {
              skippedCorruptSessions += 1
            } else if (outcome.status === 'transient-error') {
              sawTransientLock = true
            }
            sliceCount += 1
            if (this.nowFn() - sliceStarted >= this.reconcileBatchBudgetMs) {
              break
            }
          }

          if (idx < targets.length && this.reconcileYieldMs > 0) {
            await sleepAsync(this.reconcileYieldMs)
          }
        }

        if (this.disposed || gen !== this.reconcileGeneration) {
          return {
            ok: false,
            indexedSessions,
            indexedMessages,
            removedOrphanSessions,
            skippedCorruptSessions,
            durationMs: Math.max(0, this.nowFn() - startedAt),
            status: this.getStatus(),
            error: 'Reconcile cancelled'
          }
        }

        if (sawTransientLock && !this.disposed && !this.dirtyTimer) {
          this.scheduleDirtyFlushTimer(Math.max(100, this.dirtyDebounceMs))
        }

        if (this.db && !this.disposed && gen === this.reconcileGeneration) {
          const completedAt = this.nowFn()
          this.writeStateKey(this.db, 'last_full_reconcile_at', String(completedAt))
          this.writeStateKey(this.db, 'corrupt_recovery_count', String(this.corruptRecoveryCount))
          this.lastReconcileAt = completedAt
          this.rebuilding = false
          this.state = 'ready'
          this.degradedReason = null
          if (indexedSessions > 0 || removedOrphanSessions > 0 || opts.forceFull) {
            this.checkpointWal('PASSIVE')
          }
        }

        return {
          ok: true,
          indexedSessions,
          indexedMessages,
          removedOrphanSessions,
          skippedCorruptSessions,
          durationMs: Math.max(0, this.nowFn() - startedAt),
          status: this.getStatus()
        }
      } catch (err) {
        if (gen === this.reconcileGeneration) {
          this.rebuilding = false
        }
        if (gen === this.reconcileGeneration && isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'reconcile', !opts.allowRetryFromDegraded)
        }
        return {
          ok: false,
          indexedSessions,
          indexedMessages,
          removedOrphanSessions,
          skippedCorruptSessions,
          durationMs: Math.max(0, this.nowFn() - startedAt),
          status: this.getStatus(),
          error: err instanceof Error ? err.message : String(err)
        }
      } finally {
        finished = true
        if (gen === this.reconcileGeneration) {
          this.rebuilding = false
          if (this.state === 'indexing') {
            this.state = this.db ? 'ready' : 'degraded-memory'
          }
        }
        if (taskRef && this.activeReconcilePromise === taskRef) {
          this.activeReconcilePromise = null
        }
        if (!this.disposed && !this.rebuilding && this.dirtyVersionBySession.size > 0) {
          this.scheduleDirtyFlushTimer(0)
        }
      }
    })()

    taskRef = task
    if (!finished) {
      this.activeReconcilePromise = task
    }
    return task
  }

  getWalCheckpointCount(): number {
    return this.walCheckpointCount
  }

  checkpointWal(mode: 'PASSIVE' | 'TRUNCATE' = 'PASSIVE'): {
    ok: boolean
    busy: number
    log: number
    checkpointed: number
  } {
    if (this.disposed || this.inMemory || !this.db) {
      return { ok: false, busy: 0, log: 0, checkpointed: 0 }
    }
    const safeMode = mode === 'TRUNCATE' ? 'TRUNCATE' : 'PASSIVE'
    try {
      const rows = this.db.pragma(`wal_checkpoint(${safeMode})`) as Array<{
        busy?: number
        log?: number
        checkpointed?: number
      }>
      const first = Array.isArray(rows) ? rows[0] : undefined
      this.walCheckpointCount += 1
      this.writesSinceLastCheckpoint = 0
      return {
        ok: true,
        busy: typeof first?.busy === 'number' ? first.busy : 0,
        log: typeof first?.log === 'number' ? first.log : 0,
        checkpointed: typeof first?.checkpointed === 'number' ? first.checkpointed : 0
      }
    } catch (err) {
      this.diagnostics?.debugThrottled(
        'fts.wal-checkpoint.error',
        { mode: safeMode, ...formatDiagnosticError(err) },
        'fts.wal-checkpoint.error'
      )
      return { ok: false, busy: 0, log: 0, checkpointed: 0 }
    }
  }

  private upsertSessionRowsInDb(
    db: Database.Database,
    sessionId: string,
    mtimeMs: number,
    fileSize: number,
    rows: ExtractedDocInsertRow[] | null,
    corruptSkipped: boolean
  ): void {
    const now = this.nowFn()
    const delDocs = db.prepare('DELETE FROM session_search_docs WHERE session_id = ?')
    const insDoc = db.prepare(
      `INSERT INTO session_search_docs (
        session_id, message_index, message_id, role, timestamp,
        content_text, tool_calls_text, steps_text, thinking_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const upsertMeta = db.prepare(
      `INSERT INTO session_search_meta (
        session_id, mtime_ms, file_size, message_count, indexed_at, corrupt_skipped
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        file_size = excluded.file_size,
        message_count = excluded.message_count,
        indexed_at = excluded.indexed_at,
        corrupt_skipped = excluded.corrupt_skipped`
    )

    const tx = db.transaction(() => {
      delDocs.run(sessionId)
      if (!corruptSkipped && rows) {
        for (const r of rows) {
          insDoc.run(
            r.sessionId,
            r.messageIndex,
            r.messageId,
            r.role,
            r.timestamp,
            r.contentText,
            r.toolCallsText,
            r.stepsText,
            r.thinkingText
          )
        }
      }
      upsertMeta.run(
        sessionId,
        Math.round(mtimeMs),
        fileSize,
        corruptSkipped || !rows ? 0 : rows.length,
        now,
        corruptSkipped ? 1 : 0
      )
    })
    tx()
  }

  private removeSessionFromDb(db: Database.Database, sessionId: string): void {
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM session_search_docs WHERE session_id = ?').run(sessionId)
      db.prepare('DELETE FROM session_search_meta WHERE session_id = ?').run(sessionId)
    })
    tx()
  }

  indexSessionSync(
    sessionId: string,
    force = false
  ):
    | { status: 'missing' }
    | { status: 'corrupt' }
    | { status: 'transient-error' }
    | { status: 'unchanged'; messageCount: number }
    | { status: 'indexed'; messageCount: number }
    | { status: 'db-error' } {
    const db = this.ensureOpen()
    if (!db) return { status: 'db-error' }

    this.bumpSessionOpVersion(sessionId)
    const capturedDirtyVersion = this.dirtyVersionBySession.get(sessionId)
    const isDirty = capturedDirtyVersion !== undefined
    let filePath: string
    try {
      filePath = this.paths.sessionMessagesPath(sessionId)
    } catch {
      try {
        this.upsertSessionRowsInDb(db, sessionId, 0, 0, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionSync:invalid-path', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    let stat: fs.Stats | undefined
    try {
      stat = fs.statSync(filePath, { throwIfNoEntry: false })
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        try {
          this.removeSessionFromDb(db, sessionId)
          this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
        } catch (dbErr) {
          if (isSqliteCorruptionOrIoError(dbErr)) {
            this.handleDatabaseFailure(dbErr, 'indexSessionSync:missing', true)
            return { status: 'db-error' }
          }
        }
        return { status: 'missing' }
      }
      if (isTransientFsLockError(err)) {
        this.ensureSessionDirty(sessionId)
        return { status: 'transient-error' }
      }
      try {
        this.upsertSessionRowsInDb(db, sessionId, 0, 0, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (dbErr) {
        if (isSqliteCorruptionOrIoError(dbErr)) {
          this.handleDatabaseFailure(dbErr, 'indexSessionSync:stat-error', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    if (!stat) {
      try {
        this.removeSessionFromDb(db, sessionId)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionSync:missing', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'missing' }
    }

    const roundedMtime = Math.round(stat.mtimeMs)
    if (!force && !isDirty) {
      try {
        const meta = db
          .prepare(
            'SELECT mtime_ms, file_size, message_count, corrupt_skipped FROM session_search_meta WHERE session_id = ?'
          )
          .get(sessionId) as
          | { mtime_ms: number; file_size: number; message_count: number; corrupt_skipped: number }
          | undefined
        if (meta && meta.mtime_ms === roundedMtime && meta.file_size === stat.size) {
          return meta.corrupt_skipped === 1
            ? { status: 'corrupt' }
            : { status: 'unchanged', messageCount: meta.message_count }
        }
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionSync:meta-read', true)
          return { status: 'db-error' }
        }
      }
    }

    if (!stat.isFile() || stat.size <= 0 || stat.size > this.maxFileBytes) {
      try {
        this.upsertSessionRowsInDb(db, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionSync:oversize', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    let rawBuf: Buffer
    try {
      rawBuf = fs.readFileSync(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        try {
          this.removeSessionFromDb(db, sessionId)
          this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
        } catch (dbErr) {
          if (isSqliteCorruptionOrIoError(dbErr)) {
            this.handleDatabaseFailure(dbErr, 'indexSessionSync:read-enoent', true)
            return { status: 'db-error' }
          }
        }
        return { status: 'missing' }
      }
      if (isTransientFsLockError(err)) {
        this.ensureSessionDirty(sessionId)
        return { status: 'transient-error' }
      }
      try {
        this.upsertSessionRowsInDb(db, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (dbErr) {
        if (isSqliteCorruptionOrIoError(dbErr)) {
          this.handleDatabaseFailure(dbErr, 'indexSessionSync:read-error', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    const decoded = decodeSessionMessagesBuffer(rawBuf)
    if (decoded.status !== 'ok') {
      try {
        this.upsertSessionRowsInDb(db, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionSync:corrupt-json', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    const rows = extractDocRowsForSession(sessionId, decoded.messages)
    try {
      this.upsertSessionRowsInDb(db, sessionId, stat.mtimeMs, stat.size, rows, false)
      this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      return { status: 'indexed', messageCount: rows.length }
    } catch (err) {
      if (isSqliteCorruptionOrIoError(err)) {
        this.handleDatabaseFailure(err, 'indexSessionSync:write', true)
      }
      return { status: 'db-error' }
    }
  }

  async indexSessionAsync(
    sessionId: string,
    force = false,
    expectedGeneration?: number
  ): Promise<
    | { status: 'missing' }
    | { status: 'corrupt' }
    | { status: 'transient-error' }
    | { status: 'cancelled' }
    | { status: 'superseded' }
    | { status: 'unchanged'; messageCount: number }
    | { status: 'indexed'; messageCount: number }
    | { status: 'db-error' }
  > {
    const db = this.ensureOpen()
    if (!db) return { status: 'db-error' }

    const startGen = expectedGeneration ?? this.reconcileGeneration
    const startDb = db
    const isStale = (): boolean =>
      this.disposed || this.reconcileGeneration !== startGen || !this.db || this.db !== startDb

    const opVersion = this.bumpSessionOpVersion(sessionId)
    const isSuperseded = (): boolean => this.sessionOpVersionBySession.get(sessionId) !== opVersion

    const capturedDirtyVersion = this.dirtyVersionBySession.get(sessionId)
    const isDirty = capturedDirtyVersion !== undefined
    let filePath: string
    try {
      filePath = this.paths.sessionMessagesPath(sessionId)
    } catch {
      try {
        this.upsertSessionRowsInDb(db, sessionId, 0, 0, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionAsync:invalid-path', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(filePath)
    } catch (err) {
      if (isStale()) return { status: 'cancelled' }
      if (isSuperseded()) return { status: 'superseded' }
      const activeDb = this.db
      if (!activeDb) return { status: 'db-error' }
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        try {
          this.removeSessionFromDb(activeDb, sessionId)
          this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
        } catch (dbErr) {
          if (isStale()) return { status: 'cancelled' }
          if (isSqliteCorruptionOrIoError(dbErr)) {
            this.handleDatabaseFailure(dbErr, 'indexSessionAsync:missing', true)
            return { status: 'db-error' }
          }
        }
        return { status: 'missing' }
      }
      if (isTransientFsLockError(err)) {
        this.ensureSessionDirty(sessionId)
        return { status: 'transient-error' }
      }
      try {
        this.upsertSessionRowsInDb(activeDb, sessionId, 0, 0, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (dbErr) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(dbErr)) {
          this.handleDatabaseFailure(dbErr, 'indexSessionAsync:stat-error', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    if (isStale()) return { status: 'cancelled' }
    if (isSuperseded()) return { status: 'superseded' }
    const activeDbAfterStat = this.db
    if (!activeDbAfterStat) return { status: 'db-error' }

    const roundedMtime = Math.round(stat.mtimeMs)
    if (!force && !isDirty) {
      try {
        const meta = activeDbAfterStat
          .prepare(
            'SELECT mtime_ms, file_size, message_count, corrupt_skipped FROM session_search_meta WHERE session_id = ?'
          )
          .get(sessionId) as
          | { mtime_ms: number; file_size: number; message_count: number; corrupt_skipped: number }
          | undefined
        if (meta && meta.mtime_ms === roundedMtime && meta.file_size === stat.size) {
          return meta.corrupt_skipped === 1
            ? { status: 'corrupt' }
            : { status: 'unchanged', messageCount: meta.message_count }
        }
      } catch (err) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionAsync:meta-read', true)
          return { status: 'db-error' }
        }
      }
    }

    if (!stat.isFile() || stat.size <= 0 || stat.size > this.maxFileBytes) {
      try {
        this.upsertSessionRowsInDb(activeDbAfterStat, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionAsync:oversize', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    let rawBuf: Buffer
    try {
      rawBuf = await fs.promises.readFile(filePath)
    } catch (err) {
      if (isStale()) return { status: 'cancelled' }
      if (isSuperseded()) return { status: 'superseded' }
      const curDb = this.db
      if (!curDb) return { status: 'db-error' }
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        try {
          this.removeSessionFromDb(curDb, sessionId)
          this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
        } catch (dbErr) {
          if (isStale()) return { status: 'cancelled' }
          if (isSqliteCorruptionOrIoError(dbErr)) {
            this.handleDatabaseFailure(dbErr, 'indexSessionAsync:read-enoent', true)
            return { status: 'db-error' }
          }
        }
        return { status: 'missing' }
      }
      if (isTransientFsLockError(err)) {
        this.ensureSessionDirty(sessionId)
        return { status: 'transient-error' }
      }
      try {
        this.upsertSessionRowsInDb(curDb, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (dbErr) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(dbErr)) {
          this.handleDatabaseFailure(dbErr, 'indexSessionAsync:read-error', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    if (isStale()) return { status: 'cancelled' }
    if (isSuperseded()) return { status: 'superseded' }
    const curDb = this.db
    if (!curDb) return { status: 'db-error' }

    const decoded = decodeSessionMessagesBuffer(rawBuf)
    if (decoded.status !== 'ok') {
      try {
        this.upsertSessionRowsInDb(curDb, sessionId, stat.mtimeMs, stat.size, null, true)
        this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      } catch (err) {
        if (isStale()) return { status: 'cancelled' }
        if (isSqliteCorruptionOrIoError(err)) {
          this.handleDatabaseFailure(err, 'indexSessionAsync:corrupt-json', true)
          return { status: 'db-error' }
        }
      }
      return { status: 'corrupt' }
    }

    const rows = extractDocRowsForSession(sessionId, decoded.messages)
    try {
      this.upsertSessionRowsInDb(curDb, sessionId, stat.mtimeMs, stat.size, rows, false)
      this.clearDirtyIfVersionUnchanged(sessionId, capturedDirtyVersion)
      return { status: 'indexed', messageCount: rows.length }
    } catch (err) {
      if (isStale()) return { status: 'cancelled' }
      if (isSqliteCorruptionOrIoError(err)) {
        this.handleDatabaseFailure(err, 'indexSessionAsync:write', true)
      }
      return { status: 'db-error' }
    }
  }

  private executeIndexedQuery(
    db: Database.Database,
    indexedSessionIds: string[],
    sessionRankById: Map<string, number>,
    tokens: readonly ParsedSearchToken[],
    limit: number
  ): {
    engineMode: Extract<SessionSearchEngineMode, 'fts5' | 'fts5-hybrid'>
    matchedRows: SearchDocRow[]
  } {
    if (indexedSessionIds.length === 0) {
      const ftsExpr = buildFts5TrigramMatchExpr(tokens)
      const hasShort = tokens.some((t) => unicodeCharLength(t.lower.replace(/\0/g, '')) < 3)
      return {
        engineMode: ftsExpr && !hasShort ? 'fts5' : 'fts5-hybrid',
        matchedRows: []
      }
    }

    const ftsMatchExpr = buildFts5TrigramMatchExpr(tokens)
    const hasShortTokens = tokens.some((t) => unicodeCharLength(t.lower.replace(/\0/g, '')) < 3)

    if (ftsMatchExpr) {
      const engineMode: Extract<SessionSearchEngineMode, 'fts5' | 'fts5-hybrid'> = hasShortTokens
        ? 'fts5-hybrid'
        : 'fts5'
      let rawRows: SearchDocRow[]
      if (indexedSessionIds.length <= MAX_SQL_IN_CLAUSE_IDS) {
        const placeholders = indexedSessionIds.map(() => '?').join(', ')
        rawRows = db
          .prepare(
            `SELECT d.doc_id, d.session_id, d.message_index, d.message_id, d.role, d.timestamp,
                    d.content_text, d.tool_calls_text, d.steps_text, d.thinking_text
             FROM session_search_fts f
             JOIN session_search_docs d ON d.doc_id = f.rowid
             WHERE session_search_fts MATCH ?
               AND d.session_id IN (${placeholders})`
          )
          .all(ftsMatchExpr, ...indexedSessionIds) as SearchDocRow[]
      } else {
        const allMatched = db
          .prepare(
            `SELECT d.doc_id, d.session_id, d.message_index, d.message_id, d.role, d.timestamp,
                    d.content_text, d.tool_calls_text, d.steps_text, d.thinking_text
             FROM session_search_fts f
             JOIN session_search_docs d ON d.doc_id = f.rowid
             WHERE session_search_fts MATCH ?`
          )
          .all(ftsMatchExpr) as SearchDocRow[]
        const allowed = new Set(indexedSessionIds)
        rawRows = allMatched.filter((row) => allowed.has(row.session_id))
      }

      rawRows.sort(
        (a, b) =>
          (sessionRankById.get(a.session_id) ?? Number.MAX_SAFE_INTEGER) -
            (sessionRankById.get(b.session_id) ?? Number.MAX_SAFE_INTEGER) ||
          b.message_index - a.message_index
      )

      return { engineMode, matchedRows: rawRows }
    }

    // Path 2: All query tokens have < 3 Unicode code points (e.g. 1-2 char CJK or "AI").
    // Trigram cannot index 1-2 char tokens, so execute parameterized LIKE in recency-ordered
    // batches on `session_search_docs` and stop early once `limit + 1` verified matches are found.
    const matchedRows: SearchDocRow[] = []
    let verifiedCount = 0
    const targetVerified = limit + 1

    const likeClauses: string[] = []
    const likeParamsTemplate: string[] = []
    for (const token of tokens) {
      const cleaned = token.lower.replace(/\0/g, '')
      if (!cleaned) continue
      const lowerPat = `%${escapeSqlLikePattern(cleaned)}%`
      const upper = cleaned.toUpperCase()
      if (isPureAscii(cleaned) || upper === cleaned) {
        likeClauses.push(
          `(content_text LIKE ? ESCAPE '\\' OR tool_calls_text LIKE ? ESCAPE '\\' OR steps_text LIKE ? ESCAPE '\\' OR thinking_text LIKE ? ESCAPE '\\')`
        )
        likeParamsTemplate.push(lowerPat, lowerPat, lowerPat, lowerPat)
      } else {
        const upperPat = `%${escapeSqlLikePattern(upper)}%`
        likeClauses.push(
          `(content_text LIKE ? ESCAPE '\\' OR content_text LIKE ? ESCAPE '\\' OR tool_calls_text LIKE ? ESCAPE '\\' OR tool_calls_text LIKE ? ESCAPE '\\' OR steps_text LIKE ? ESCAPE '\\' OR steps_text LIKE ? ESCAPE '\\' OR thinking_text LIKE ? ESCAPE '\\' OR thinking_text LIKE ? ESCAPE '\\')`
        )
        likeParamsTemplate.push(
          lowerPat,
          upperPat,
          lowerPat,
          upperPat,
          lowerPat,
          upperPat,
          lowerPat,
          upperPat
        )
      }
    }

    if (likeClauses.length === 0) {
      return { engineMode: 'fts5-hybrid', matchedRows: [] }
    }
    const tokenPredicateSql = likeClauses.join(' AND ')

    for (let offset = 0; offset < indexedSessionIds.length; offset += SHORT_TOKEN_BATCH_SESSIONS) {
      const batch = indexedSessionIds.slice(offset, offset + SHORT_TOKEN_BATCH_SESSIONS)
      const placeholders = batch.map(() => '?').join(', ')
      const batchRows = db
        .prepare(
          `SELECT doc_id, session_id, message_index, message_id, role, timestamp,
                  content_text, tool_calls_text, steps_text, thinking_text
           FROM session_search_docs
           WHERE session_id IN (${placeholders})
             AND ${tokenPredicateSql}`
        )
        .all(...batch, ...likeParamsTemplate) as SearchDocRow[]

      batchRows.sort(
        (a, b) =>
          (sessionRankById.get(a.session_id) ?? Number.MAX_SAFE_INTEGER) -
            (sessionRankById.get(b.session_id) ?? Number.MAX_SAFE_INTEGER) ||
          b.message_index - a.message_index
      )

      for (const row of batchRows) {
        const entry = rowToIndexedMessageEntry(row)
        if (!matchEntryAgainstTokens(entry, tokens)) continue
        matchedRows.push(row)
        verifiedCount += 1
        if (verifiedCount >= targetVerified) {
          return { engineMode: 'fts5-hybrid', matchedRows }
        }
      }
    }

    return { engineMode: 'fts5-hybrid', matchedRows }
  }

  querySessionsSync(
    candidateSessions: readonly Session[],
    tokens: readonly ParsedSearchToken[],
    limit: number
  ): FtsQueryCandidateResult | null {
    const db = this.ensureOpen()
    if (!db) return null

    try {
      const metaRows = db
        .prepare('SELECT session_id, corrupt_skipped FROM session_search_meta')
        .all() as Array<{ session_id: string; corrupt_skipped: number }>
      const metaMap = new Map<string, number>(metaRows.map((r) => [r.session_id, r.corrupt_skipped]))

      const flushStartedAt = this.nowFn()
      let flushedCount = 0

      const indexedSessionIds: string[] = []
      const unindexedSessions: Session[] = []
      const sessionRankById = new Map<string, number>()
      let corruptSessionCount = 0

      for (let rank = 0; rank < candidateSessions.length; rank++) {
        const session = candidateSessions[rank]!
        sessionRankById.set(session.id, rank)

        const isDirty = this.dirtyVersionBySession.has(session.id)
        const hasMeta = metaMap.has(session.id)

        if (isDirty || !hasMeta) {
          const withinBudget =
            flushedCount < this.syncFlushLimit &&
            this.nowFn() - flushStartedAt <= this.syncFlushBudgetMs
          if (withinBudget) {
            const res = this.indexSessionSync(session.id, isDirty)
            flushedCount += 1
            if (res.status === 'db-error') return null
            if (res.status === 'missing') continue
            if (res.status === 'transient-error') {
              unindexedSessions.push(session)
              continue
            }
            if (res.status === 'corrupt') {
              corruptSessionCount += 1
              continue
            }
            indexedSessionIds.push(session.id)
            continue
          }

          // Budget exceeded: leave dirty/unindexed session to caller's streaming fallback
          // so new messages are never missed during cold-start indexing.
          unindexedSessions.push(session)
          continue
        }

        if (metaMap.get(session.id) === 1) {
          corruptSessionCount += 1
          continue
        }
        indexedSessionIds.push(session.id)
      }

      const activeDb = this.db
      if (!activeDb) return null

      const execRes = this.executeIndexedQuery(
        activeDb,
        indexedSessionIds,
        sessionRankById,
        tokens,
        limit
      )

      return {
        engineMode: execRes.engineMode,
        matchedRows: execRes.matchedRows,
        indexedSessionCount: indexedSessionIds.length,
        corruptSessionCount,
        unindexedSessions
      }
    } catch (err) {
      if (isSqliteCorruptionOrIoError(err)) {
        this.handleDatabaseFailure(err, 'querySessionsSync', true)
      }
      return null
    }
  }

  async querySessionsAsync(
    candidateSessions: readonly Session[],
    tokens: readonly ParsedSearchToken[],
    limit: number
  ): Promise<FtsQueryCandidateResult | null> {
    const db = this.ensureOpen()
    if (!db) return null

    try {
      const metaRows = db
        .prepare('SELECT session_id, corrupt_skipped FROM session_search_meta')
        .all() as Array<{ session_id: string; corrupt_skipped: number }>
      const metaMap = new Map<string, number>(metaRows.map((r) => [r.session_id, r.corrupt_skipped]))

      const flushStartedAt = this.nowFn()
      let flushedCount = 0

      const indexedSessionIds: string[] = []
      const unindexedSessions: Session[] = []
      const sessionRankById = new Map<string, number>()
      let corruptSessionCount = 0

      for (let rank = 0; rank < candidateSessions.length; rank++) {
        const session = candidateSessions[rank]!
        sessionRankById.set(session.id, rank)

        const isDirty = this.dirtyVersionBySession.has(session.id)
        const hasMeta = metaMap.has(session.id)

        if (isDirty || !hasMeta) {
          const withinBudget =
            flushedCount < this.syncFlushLimit &&
            this.nowFn() - flushStartedAt <= this.syncFlushBudgetMs
          if (withinBudget) {
            const res = await this.indexSessionAsync(session.id, isDirty)
            flushedCount += 1
            if (res.status === 'db-error' || res.status === 'cancelled') return null
            if (res.status === 'superseded') {
              // Always fall back to live streaming scan when superseded so a cold unindexed
              // session whose concurrent indexing has not committed yet is never silently skipped.
              unindexedSessions.push(session)
              continue
            }
            if (res.status === 'missing') continue
            if (res.status === 'transient-error') {
              unindexedSessions.push(session)
              continue
            }
            if (res.status === 'corrupt') {
              corruptSessionCount += 1
              continue
            }
            indexedSessionIds.push(session.id)
            continue
          }

          unindexedSessions.push(session)
          continue
        }

        if (metaMap.get(session.id) === 1) {
          corruptSessionCount += 1
          continue
        }
        indexedSessionIds.push(session.id)
      }

      const activeDb = this.db
      if (!activeDb || this.disposed) return null

      const execRes = this.executeIndexedQuery(
        activeDb,
        indexedSessionIds,
        sessionRankById,
        tokens,
        limit
      )

      return {
        engineMode: execRes.engineMode,
        matchedRows: execRes.matchedRows,
        indexedSessionCount: indexedSessionIds.length,
        corruptSessionCount,
        unindexedSessions
      }
    } catch (err) {
      if (isSqliteCorruptionOrIoError(err)) {
        this.handleDatabaseFailure(err, 'querySessionsAsync', true)
      }
      return null
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.reconcileGeneration += 1
    this.cancelPendingTimers()
    this.dirtyVersionBySession.clear()
    this.sessionOpVersionBySession.clear()
    this.rebuilding = false
    this.closeDbQuietly()
  }
}
