import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import Database from 'better-sqlite3'
import type { EngineId } from '@shared/events'
import type {
  LocalGlobalUsageQuery,
  LocalGlobalUsageResult,
  LocalGlobalUsageSourceSummary,
  LocalUsageCatalogModelOption,
  LocalUsageCatalogProjectOption,
  LocalUsageProjectBreakdown,
  LocalUsageSourceId,
  UsageEngineModelBreakdown,
  UsageTimeGranularity,
  UsageTotals,
  UsageTrendBucket
} from '@shared/types'
import {
  formatModelDisplayName,
  lookupResponseModel,
  normalizeCodexModel,
  resolveAntigravityModelInfo
} from './antigravityModels'
import {
  decodeWorkspaceUris,
  parseAntigravityTimestampMs,
  parseGenMetadataProto,
  parseStepMetadataProto,
  UNASSIGNED_WORKSPACE_KEY,
  UNASSIGNED_WORKSPACE_NAME,
  type DecodedWorkspace,
  type ParsedGenMetadataProto
} from './antigravityProtobuf'
import {
  computeCacheHitRate,
  fillContinuousTrendBuckets,
  resolveTrendBucket
} from './UsageAnalyticsService'

interface ScannedUsageEvent {
  ts: number
  model: string
  displayName: string
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  /** Protobuf `message_id` when available (used for Cockpit-Tools-grade cross-fork dedup). */
  messageId: string | null
  /** Fallback dedup fingerprint for transcript/codex events without `messageId`. */
  dedupKey: string
  /** Optional Codex snapshot signature used to skip parent replay prefixes in forked rollouts. */
  codexSig?: string
}

interface ScannedConversationRecord {
  sourceId: LocalUsageSourceId
  engine: EngineId
  conversationId: string
  projectKey: string
  projectName: string
  projectPath: string
  parentConversationId: string
  nestingDepth: number
  createdAtMs: number | null
  latestTurnMs: number | null
  hasDbSource: boolean
  events: ScannedUsageEvent[]
  /** For Codex fork replay skipping: parent thread UUID if forked/spawned/continued. */
  codexParentId?: string | null
  codexThreadId?: string | null
  codexParentResolution?: 'none' | 'parent' | 'paginated' | 'continuation'
  codexSignatures?: string[]
}

interface CachedConvEntry {
  fingerprint: string
  createdAtMs: number | null
  latestTurnMs: number | null
  projectKey?: string
  projectName?: string
  projectPath?: string
  codexParentId?: string | null
  codexThreadId?: string | null
  codexParentResolution?: 'none' | 'parent' | 'paginated' | 'continuation'
  hasDbSource: boolean
  events: ScannedUsageEvent[]
}

/** Compact on-disk tuple representation for fast JSON load/save. */
type DiskEventTuple = [
  number, // ts
  string, // model
  string, // displayName
  number, // inputTokens
  number, // outputTokens
  number, // cachedReadTokens
  number, // cachedWriteTokens
  number, // reasoningTokens
  number, // totalTokens
  string | null, // messageId
  string, // dedupKey
  string? // codexSig
]

interface DiskCacheEntry {
  fp: string
  c: number | null
  l: number | null
  pk?: string
  pn?: string
  pp?: string
  cp?: string | null
  ct?: string | null
  cr?: 'none' | 'parent' | 'paginated' | 'continuation'
  db: boolean
  e: DiskEventTuple[]
}

interface DiskCachePayload {
  version: 1
  entries: Record<string, DiskCacheEntry>
}

interface SummaryDbRow {
  conversationId: string
  title: string
  lastModifiedMs: number | null
  workspaceUris: string
  parentConversationId: string
  nestingDepth: number
}

interface SwarmWorkerMeta {
  coordinatorId: string
  modelHint: string | null
}

export interface LocalUsageScannerOptions {
  roots?: Partial<Record<LocalUsageSourceId, string>>
  now?: () => number
  /** Optional persistent cache file path inside `%APPDATA%\patchbay\` (never in user repos). */
  cacheFilePath?: string | null
}

const ALL_SOURCES: readonly LocalUsageSourceId[] = ['agy-cli', 'agy-desktop', 'codex-cli']
const MAX_CACHE_ENTRIES = 8_000
const MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024
const SCAN_BATCH_SIZE = 24
const MAX_CODEX_WALK_DEPTH = 4
const RPC_HARVEST_HEAD_BYTES = 8 * 1024
const MTIME_SAFETY_MARGIN_MS = 5 * 60_000

const SOURCE_META: Record<LocalUsageSourceId, { label: string; engine: EngineId }> = {
  'agy-cli': { label: 'Antigravity CLI', engine: 'agy' },
  'agy-desktop': { label: 'Antigravity Desktop', engine: 'agy' },
  'codex-cli': { label: 'Codex CLI', engine: 'codex' }
}

function toSafeNonNegInt(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0
    return Math.floor(Math.min(raw, Number.MAX_SAFE_INTEGER))
  }
  if (typeof raw === 'string') {
    const n = Number(raw.trim())
    if (!Number.isFinite(n) || n <= 0) return 0
    return Math.floor(Math.min(n, Number.MAX_SAFE_INTEGER))
  }
  return 0
}

function round2(val: number): number {
  if (!Number.isFinite(val)) return 0
  return Math.round(val * 100) / 100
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
    'agy-cli': path.join(home, '.gemini', 'antigravity-cli'),
    'agy-desktop': path.join(home, '.gemini', 'antigravity'),
    'codex-cli': path.join(codexHome, 'sessions')
  }
}

async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

async function safeStat(filePath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(filePath)
  } catch {
    return null
  }
}

function openSqliteReadOnly(dbPath: string): Database.Database {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 200')
    db.pragma('query_only = ON')
  } catch {
    // Best-effort pragmas
  }
  return db
}

interface ResolvedAgyLayout {
  dataDir: string
  brainDir: string
  convDir: string | null
  rpcDir: string | null
  summariesDbPath: string | null
}

/**
 * Supports:
 * 1) Full Antigravity data dir (`~/.gemini/antigravity-cli` or `~/.gemini/antigravity`)
 * 2) Legacy `.../brain` root whose parent holds `conversations/` or `conversation_summaries.db`
 * 3) Standalone brain-only test fixtures (`<root>/<id>/.system_generated/logs/transcript.jsonl`)
 */
async function resolveAgyLayout(configuredRoot: string): Promise<ResolvedAgyLayout | null> {
  let rootRealPath: string
  try {
    rootRealPath = await fs.promises.realpath(configuredRoot)
    const st = await fs.promises.stat(rootRealPath)
    if (!st.isDirectory()) return null
  } catch {
    return null
  }

  const hasSubConv = Boolean((await safeStat(path.join(rootRealPath, 'conversations')))?.isDirectory())
  const hasSubBrain = Boolean((await safeStat(path.join(rootRealPath, 'brain')))?.isDirectory())
  const hasSubSummaries = Boolean((await safeStat(path.join(rootRealPath, 'conversation_summaries.db')))?.isFile())
  const hasSubRpc = Boolean(
    (await safeStat(path.join(rootRealPath, '.token-monitor', 'rpc-cache', 'v1')))?.isDirectory()
  )

  if (hasSubConv || hasSubBrain || hasSubSummaries || hasSubRpc) {
    return {
      dataDir: rootRealPath,
      brainDir: path.join(rootRealPath, 'brain'),
      convDir: hasSubConv ? path.join(rootRealPath, 'conversations') : null,
      rpcDir: hasSubRpc ? path.join(rootRealPath, '.token-monitor', 'rpc-cache', 'v1') : null,
      summariesDbPath: hasSubSummaries ? path.join(rootRealPath, 'conversation_summaries.db') : null
    }
  }

  if (path.basename(rootRealPath).toLowerCase() === 'brain') {
    const parent = path.dirname(rootRealPath)
    const parentConv = path.join(parent, 'conversations')
    const parentSummaries = path.join(parent, 'conversation_summaries.db')
    const parentRpc = path.join(parent, '.token-monitor', 'rpc-cache', 'v1')
    const hasParentConv = Boolean((await safeStat(parentConv))?.isDirectory())
    const hasParentSummaries = Boolean((await safeStat(parentSummaries))?.isFile())
    const hasParentRpc = Boolean((await safeStat(parentRpc))?.isDirectory())
    if (hasParentConv || hasParentSummaries || hasParentRpc) {
      return {
        dataDir: parent,
        brainDir: rootRealPath,
        convDir: hasParentConv ? parentConv : null,
        rpcDir: hasParentRpc ? parentRpc : null,
        summariesDbPath: hasParentSummaries ? parentSummaries : null
      }
    }
  }

  // Standalone brain-only directory (e.g. unit test fixtures)
  return {
    dataDir: rootRealPath,
    brainDir: rootRealPath,
    convDir: null,
    rpcDir: null,
    summariesDbPath: null
  }
}

function readConversationSummariesDb(
  dbPath: string
): { summaries: Map<string, SummaryDbRow>; parentLinks: Map<string, string> } {
  const summaries = new Map<string, SummaryDbRow>()
  const parentLinks = new Map<string, string>()
  let db: Database.Database | null = null
  try {
    db = openSqliteReadOnly(dbPath)
    try {
      const parentRows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all() as Array<{ conversation_id: unknown; parent_id: unknown }>
      for (const row of parentRows) {
        const cid = String(row.conversation_id ?? '').trim()
        const pid = String(row.parent_id ?? '').trim()
        if (cid && pid) parentLinks.set(cid, pid)
      }
    } catch {
      // Optional table
    }

    let rows: Array<Record<string, unknown>>
    try {
      rows = db
        .prepare(
          `SELECT conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth
           FROM conversation_summaries`
        )
        .all() as Array<Record<string, unknown>>
    } catch {
      rows = db
        .prepare(
          `SELECT conversation_id, title, last_modified_time, workspace_uris
           FROM conversation_summaries`
        )
        .all() as Array<Record<string, unknown>>
    }

    for (const r of rows) {
      const cid = String(r.conversation_id ?? '').trim()
      if (!cid) continue
      summaries.set(cid, {
        conversationId: cid,
        title: String(r.title ?? ''),
        lastModifiedMs: parseAntigravityTimestampMs(r.last_modified_time),
        workspaceUris: String(r.workspace_uris ?? ''),
        parentConversationId: String(r.parent_conversation_id ?? '').trim(),
        nestingDepth: toSafeNonNegInt(r.nesting_depth)
      })
    }
  } catch {
    // Gracefully degrade if summaries DB is unreadable/locked
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
  return { summaries, parentLinks }
}

async function harvestRpcDynamicEnums(
  rpcDir: string,
  dynamicEnumMap: Map<string, string>
): Promise<Map<string, { usagePath: string; size: number; mtimeMs: number }>> {
  const rpcSessions = new Map<string, { usagePath: string; size: number; mtimeMs: number }>()
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(rpcDir, { withFileTypes: true })
  } catch {
    return rpcSessions
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name || entry.name.startsWith('.')) continue
    const usagePath = path.join(rpcDir, entry.name, 'usage.jsonl')
    const st = await safeStat(usagePath)
    if (!st || !st.isFile() || st.size <= 0) continue
    rpcSessions.set(entry.name, { usagePath, size: st.size, mtimeMs: Math.floor(st.mtimeMs) })

    // Harvest dynamic model enum -> friendly model mapping from head of usage.jsonl
    let fh: fs.promises.FileHandle | null = null
    try {
      fh = await fs.promises.open(usagePath, 'r')
      const len = Math.min(st.size, RPC_HARVEST_HEAD_BYTES)
      const buf = Buffer.allocUnsafe(len)
      const { bytesRead } = await fh.read(buf, 0, len, 0)
      const text = buf.subarray(0, bytesRead).toString('utf8')
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || !line.includes('"model"')) continue
        let obj: Record<string, unknown>
        try {
          const parsed = JSON.parse(line)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
          obj = parsed as Record<string, unknown>
        } catch {
          continue
        }
        const friendly = typeof obj.model === 'string' ? obj.model.trim() : ''
        if (!friendly || friendly.toUpperCase().startsWith('MODEL_PLACEHOLDER_')) continue
        const rawObj = obj.raw && typeof obj.raw === 'object' ? (obj.raw as Record<string, unknown>) : null
        const cm = rawObj?.chatModel && typeof rawObj.chatModel === 'object'
          ? (rawObj.chatModel as Record<string, unknown>)
          : null
        const usageObj = cm?.usage && typeof cm.usage === 'object'
          ? (cm.usage as Record<string, unknown>)
          : null
        const customMeta = cm?.customMetadata && typeof cm.customMetadata === 'object'
          ? (cm.customMetadata as Record<string, unknown>)
          : null
        for (const cand of [cm?.model, usageObj?.model, customMeta?.model_enum]) {
          if (typeof cand === 'string' && cand.trim()) {
            dynamicEnumMap.set(cand.trim(), friendly)
          }
        }
      }
    } catch {
      // ignore head read failure
    } finally {
      await fh?.close().catch(() => {})
    }
  }
  return rpcSessions
}

async function readSwarmMembersFile(
  brainConvId: string,
  membersPath: string
): Promise<Array<[string, SwarmWorkerMeta]>> {
  try {
    const raw = await fs.promises.readFile(membersPath, 'utf8')
    const root = JSON.parse(raw) as Record<string, unknown>
    const membersVal = root?.members
    if (!membersVal) return []

    const entries: Array<Record<string, unknown>> = []
    if (Array.isArray(membersVal)) {
      for (const item of membersVal) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          entries.push(item as Record<string, unknown>)
        }
      }
    } else if (typeof membersVal === 'object') {
      for (const item of Object.values(membersVal as Record<string, unknown>)) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          entries.push(item as Record<string, unknown>)
        }
      }
    }

    let coordinatorId = brainConvId
    for (const m of entries) {
      const role = typeof m.role === 'string' ? m.role.trim().toLowerCase() : 'worker'
      if (role === 'coordinator' && typeof m.conversation_id === 'string' && m.conversation_id.trim()) {
        coordinatorId = m.conversation_id.trim()
        break
      }
    }

    const workers: Array<[string, SwarmWorkerMeta]> = []
    for (const m of entries) {
      const role = typeof m.role === 'string' ? m.role.trim().toLowerCase() : 'worker'
      if (role === 'coordinator') continue
      const wid = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : ''
      if (!wid) continue
      const modelHintRaw = m.applied_model ?? m.model ?? m.desired_model
      const modelHint =
        typeof modelHintRaw === 'string' && modelHintRaw.trim() ? modelHintRaw.trim() : null
      workers.push([wid, { coordinatorId, modelHint }])
    }
    return workers
  } catch {
    return []
  }
}

async function inferWorkspaceFromTranscript(transcriptPath: string): Promise<DecodedWorkspace | null> {
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let linesRead = 0
  try {
    for await (const rawLine of rl) {
      linesRead += 1
      if (linesRead > 48) break
      const line = rawLine.trim()
      if (!line) continue
      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        obj = parsed as Record<string, unknown>
      } catch {
        continue
      }
      for (const key of ['workspacePath', 'workspace_path', 'cwd', 'workingDirectory']) {
        const val = obj[key]
        if (typeof val === 'string' && val.trim()) {
          const ws = decodeWorkspaceUris(val)
          if (ws.workspaceKey !== UNASSIGNED_WORKSPACE_KEY) return ws
        }
      }
      const arr = obj.workspacePaths
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) {
            const ws = decodeWorkspaceUris(item)
            if (ws.workspaceKey !== UNASSIGNED_WORKSPACE_KEY) return ws
          }
        }
      }
    }
  } catch {
    // ignore
  } finally {
    rl.close()
    stream.destroy()
  }
  return null
}

async function parseRpcUsageJsonlByStep(
  filePath: string,
  fallbackTs: number,
  dynamicEnumMap: ReadonlyMap<string, string>,
  modelHint: string | null
): Promise<Map<number, ScannedUsageEvent>> {
  const byStep = new Map<number, ScannedUsageEvent>()
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let fallbackSeq = 0

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue
      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        obj = parsed as Record<string, unknown>
      } catch {
        continue
      }
      if (typeof obj.recordType === 'string' && obj.recordType !== 'usage') continue

      const rawObj = obj.raw && typeof obj.raw === 'object' ? (obj.raw as Record<string, unknown>) : null
      const cm = rawObj?.chatModel && typeof rawObj.chatModel === 'object'
        ? (rawObj.chatModel as Record<string, unknown>)
        : null
      const rawUsage = cm?.usage && typeof cm.usage === 'object'
        ? (cm.usage as Record<string, unknown>)
        : null
      const customMeta = cm?.customMetadata && typeof cm.customMetadata === 'object'
        ? (cm.customMetadata as Record<string, unknown>)
        : null

      const stepIndices = Array.isArray(rawObj?.stepIndices) ? rawObj!.stepIndices : null
      const stepIndex =
        stepIndices && stepIndices.length > 0
          ? toSafeNonNegInt(stepIndices[0])
          : obj.stepIndex !== undefined
            ? toSafeNonNegInt(obj.stepIndex)
            : obj.sequence !== undefined
              ? toSafeNonNegInt(obj.sequence)
              : fallbackSeq
      fallbackSeq += 1

      const uncachedInput = toSafeNonNegInt(obj.inputTokens ?? rawUsage?.inputTokens)
      const thinkingTokens = toSafeNonNegInt(
        obj.reasoningTokens ?? obj.thinkingTokens ?? rawUsage?.thinkingOutputTokens
      )
      const cachedRead = toSafeNonNegInt(obj.cacheReadTokens ?? rawUsage?.cacheReadTokens)
      const cachedWrite = toSafeNonNegInt(obj.cacheWriteTokens ?? rawUsage?.cacheWriteTokens)
      let responseOutput: number
      if (obj.outputTokens !== undefined && obj.outputTokens !== null) {
        responseOutput = toSafeNonNegInt(obj.outputTokens)
      } else if (rawUsage?.responseOutputTokens !== undefined && rawUsage?.responseOutputTokens !== null) {
        responseOutput = toSafeNonNegInt(rawUsage.responseOutputTokens)
      } else {
        responseOutput = Math.max(0, toSafeNonNegInt(rawUsage?.outputTokens) - thinkingTokens)
      }

      const inputTokens = uncachedInput + cachedRead + cachedWrite
      const outputTokens = responseOutput + thinkingTokens
      const totalTokens = inputTokens + outputTokens
      if (totalTokens <= 0) continue

      const ts =
        parseAntigravityTimestampMs(obj.timestamp ?? obj.createdAt) ?? fallbackTs
      const friendlyModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
      const rawModelEnum =
        (typeof cm?.model === 'string' && cm.model.trim()) ||
        (typeof rawUsage?.model === 'string' && rawUsage.model.trim()) ||
        (typeof customMeta?.model_enum === 'string' && customMeta.model_enum.trim()) ||
        null
      const responseModel =
        typeof cm?.responseModel === 'string' && cm.responseModel.trim()
          ? cm.responseModel.trim()
          : null

      let resolved = resolveAntigravityModelInfo({
        friendlyModel,
        rawModelEnum,
        responseModel,
        dynamicEnumMap
      })
      if (resolved.modelId === 'unknown' && modelHint) {
        resolved = resolveAntigravityModelInfo({ friendlyModel: modelHint, dynamicEnumMap })
      }
      const messageIdRaw = rawUsage?.messageId ?? obj.messageId
      const messageId =
        typeof messageIdRaw === 'string' && messageIdRaw.trim() ? messageIdRaw.trim() : null

      const dedupKey = messageId
        ? `agy:msg:${messageId}`
        : `agy:rpc:${ts}|${resolved.modelId}|${stepIndex}|${inputTokens}|${cachedRead}|${cachedWrite}|${outputTokens}`

      byStep.set(stepIndex, {
        ts,
        model: resolved.modelId,
        displayName: resolved.displayName,
        inputTokens,
        outputTokens,
        cachedReadTokens: cachedRead,
        cachedWriteTokens: cachedWrite,
        reasoningTokens: thinkingTokens,
        totalTokens,
        messageId,
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return byStep
}

async function parseAgyTranscriptByStep(
  filePath: string,
  sourceId: LocalUsageSourceId,
  fallbackTs: number,
  dynamicEnumMap: ReadonlyMap<string, string>,
  modelHint: string | null
): Promise<{ createdAtMs: number | null; byStep: Map<number, ScannedUsageEvent> }> {
  const byStep = new Map<number, ScannedUsageEvent>()
  let createdAtMs: number | null = null
  const st = await safeStat(filePath)
  if (!st || !st.isFile() || st.size > MAX_SINGLE_FILE_BYTES) {
    return { createdAtMs, byStep }
  }
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  let lineIdx = 0

  try {
    for await (const rawLine of rl) {
      lineIdx += 1
      const line = rawLine.trim()
      if (!line) continue
      const hasTokenKey =
        line.includes('input_tokens') ||
        line.includes('output_tokens') ||
        line.includes('cache_read_tokens')
      if (createdAtMs !== null && !hasTokenKey) continue

      let obj: Record<string, unknown>
      try {
        const parsed = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        obj = parsed as Record<string, unknown>
      } catch {
        continue
      }

      const stepIdx =
        typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
          ? Math.floor(obj.step_index)
          : lineIdx
      const parsedTs = parseAntigravityTimestampMs(obj.created_at)
      if ((stepIdx === 0 || createdAtMs === null) && parsedTs !== null) {
        createdAtMs = parsedTs
      }
      if (!hasTokenKey) continue

      // Match Cockpit Tools: skip non-planner rows when explicit `type` is present unless it's PLANNER_RESPONSE
      // (preserve support for minimal test rows without `type` field).
      const rowType = typeof obj.type === 'string' ? obj.type : null
      if (rowType !== null && rowType !== 'PLANNER_RESPONSE') continue

      const uncachedInput = toSafeNonNegInt(obj.input_tokens)
      const cachedRead = toSafeNonNegInt(obj.cache_read_tokens)
      const cachedWrite = toSafeNonNegInt(obj.cache_write_tokens)
      const thinkingTokens = toSafeNonNegInt(obj.thinking_tokens ?? obj.thought_tokens)
      const rawOutput = toSafeNonNegInt(obj.output_tokens)
      let responseOutput: number
      if (obj.response_output_tokens !== undefined && obj.response_output_tokens !== null) {
        responseOutput = toSafeNonNegInt(obj.response_output_tokens)
      } else if (thinkingTokens > 0 && rawOutput >= thinkingTokens) {
        responseOutput = rawOutput - thinkingTokens
      } else {
        responseOutput = rawOutput
      }

      const inputTokens = uncachedInput + cachedRead + cachedWrite
      const outputTokens = responseOutput + thinkingTokens
      const totalTokens = inputTokens + outputTokens
      if (totalTokens <= 0) continue

      const ts = parsedTs ?? fallbackTs
      const rawModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
      let resolved = rawModel
        ? resolveAntigravityModelInfo({ friendlyModel: rawModel, dynamicEnumMap })
        : modelHint
          ? resolveAntigravityModelInfo({ friendlyModel: modelHint, dynamicEnumMap })
          : { modelId: 'default', displayName: 'default' }
      if (resolved.modelId === 'unknown' && modelHint) {
        resolved = resolveAntigravityModelInfo({ friendlyModel: modelHint, dynamicEnumMap })
      }

      // Fingerprint excludes filePath so inherited fork history across sibling sessions deduplicates cleanly
      const dedupKey = `${sourceId}|${ts}|${resolved.modelId}|${stepIdx}|${inputTokens}|${cachedRead}|${cachedWrite}|${outputTokens}`

      byStep.set(stepIdx, {
        ts,
        model: resolved.modelId,
        displayName: resolved.displayName,
        inputTokens,
        outputTokens,
        cachedReadTokens: cachedRead,
        cachedWriteTokens: cachedWrite,
        reasoningTokens: thinkingTokens,
        totalTokens,
        messageId: null,
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return { createdAtMs, byStep }
}

/**
 * Extracts exact token events from an Antigravity `conversations/<id>.db` SQLite database
 * (strictly read-only), matching `cockpit-tools/antigravity_token_usage/scanner.rs`:
 * - Primary: `steps.metadata` Protobuf field 9 (`usage`) + `gen_metadata` model/usage
 * - Per-step fallback for planner steps (`step_type === 15`): RPC cache -> `transcript.jsonl`
 */
async function extractAgySqliteConversation(
  dbPath: string,
  sourceId: LocalUsageSourceId,
  rpcUsagePath: string | null,
  transcriptPath: string | null,
  fallbackTs: number,
  dynamicEnumMap: ReadonlyMap<string, string>,
  modelHint: string | null
): Promise<{ createdAtMs: number | null; events: ScannedUsageEvent[] }> {
  let db: Database.Database | null = null
  let createdAtMs: number | null = null
  const stepRows: Array<{ idx: number; stepType: number; meta: ReturnType<typeof parseStepMetadataProto> }> = []
  const genByStep = new Map<number, ParsedGenMetadataProto>()

  try {
    db = openSqliteReadOnly(dbPath)

    // Created timestamp from step 0 metadata if present
    try {
      const firstRow = db.prepare('SELECT metadata FROM steps WHERE idx = 0').get() as
        | { metadata: Buffer | null }
        | undefined
      if (firstRow?.metadata && firstRow.metadata.length > 0) {
        createdAtMs = parseStepMetadataProto(firstRow.metadata).timestampMs
      }
    } catch {
      // ignore
    }

    const rawSteps = db
      .prepare('SELECT idx, metadata, step_type FROM steps ORDER BY idx ASC')
      .all() as Array<{ idx: number; metadata: Buffer | null; step_type: number | null }>

    for (const r of rawSteps) {
      const idx = Math.max(0, Math.floor(Number(r.idx) || 0))
      const stepType = Number(r.step_type ?? 0)
      const meta =
        r.metadata && r.metadata.length > 0
          ? parseStepMetadataProto(r.metadata)
          : { timestampMs: null, usage: null, fallbackModelEnum: null }
      // Eligible usage step: planner (15) OR any step with explicit nonzero own usage
      if (stepType === 15 || (meta.usage !== null && meta.usage.totalTokens > 0)) {
        stepRows.push({ idx, stepType, meta })
      }
    }

    if (stepRows.length > 0) {
      const needGenUsage = stepRows.some((s) => s.stepType === 15 && s.meta.usage === null)
      try {
        const genRows = db.prepare('SELECT data FROM gen_metadata').all() as Array<{
          data: Buffer | null
        }>
        for (const gr of genRows) {
          if (!gr.data || gr.data.length === 0) continue
          const parsed = parseGenMetadataProto(gr.data, needGenUsage)
          for (const sIdx of parsed.stepIndices) {
            genByStep.set(sIdx, parsed)
          }
        }
      } catch {
        // Optional table
      }
    }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }

  let lazyRpcByStep: Map<number, ScannedUsageEvent> | null = null
  let lazyTranscriptByStep: Map<number, ScannedUsageEvent> | null = null
  const events: ScannedUsageEvent[] = []
  const seenLocalMsgIds = new Set<string>()

  for (const { idx, stepType, meta } of stepRows) {
    if (createdAtMs === null && meta.timestampMs !== null) {
      createdAtMs = meta.timestampMs
    }
    const genMeta = genByStep.get(idx) ?? null
    const generationFriendly =
      genMeta?.friendlyModel && lookupResponseModel(genMeta.friendlyModel)
        ? lookupResponseModel(genMeta.friendlyModel)
        : null

    const protoUsage = meta.usage ?? (stepType === 15 ? genMeta?.usage ?? null : null)

    if (protoUsage && protoUsage.totalTokens > 0) {
      if (protoUsage.messageId) {
        if (seenLocalMsgIds.has(protoUsage.messageId)) continue
        seenLocalMsgIds.add(protoUsage.messageId)
      }

      const rawModelEnum =
        (protoUsage.modelEnum !== null ? String(protoUsage.modelEnum) : null) ??
        genMeta?.modelEnumPlaceholder ??
        (genMeta?.modelEnumNumeric !== null && genMeta?.modelEnumNumeric !== undefined
          ? String(genMeta.modelEnumNumeric)
          : null) ??
        (meta.fallbackModelEnum !== null ? String(meta.fallbackModelEnum) : null)

      let resolved = resolveAntigravityModelInfo({
        friendlyModel: generationFriendly,
        rawModelEnum,
        responseModel: genMeta?.responseModel ?? null,
        dynamicEnumMap
      })
      if (resolved.modelId === 'unknown' && modelHint) {
        resolved = resolveAntigravityModelInfo({ friendlyModel: modelHint, dynamicEnumMap })
      }

      const ts = meta.timestampMs ?? fallbackTs
      const inputTokens =
        protoUsage.uncachedInputTokens + protoUsage.cacheReadTokens + protoUsage.cacheWriteTokens
      const outputTokens = protoUsage.responseOutputTokens + protoUsage.thinkingTokens
      const totalTokens = protoUsage.totalTokens

      const dedupKey = protoUsage.messageId
        ? `agy:msg:${protoUsage.messageId}`
        : `${sourceId}|${ts}|${resolved.modelId}|${idx}|${inputTokens}|${protoUsage.cacheReadTokens}|${protoUsage.cacheWriteTokens}|${outputTokens}`

      events.push({
        ts,
        model: resolved.modelId,
        displayName: resolved.displayName,
        inputTokens,
        outputTokens,
        cachedReadTokens: protoUsage.cacheReadTokens,
        cachedWriteTokens: protoUsage.cacheWriteTokens,
        reasoningTokens: protoUsage.thinkingTokens,
        totalTokens,
        messageId: protoUsage.messageId,
        dedupKey
      })
      continue
    }

    if (stepType !== 15) continue

    // Fallback 1: RPC cache
    if (lazyRpcByStep === null) {
      lazyRpcByStep = rpcUsagePath
        ? await parseRpcUsageJsonlByStep(rpcUsagePath, fallbackTs, dynamicEnumMap, modelHint).catch(
            () => new Map()
          )
        : new Map()
    }
    const rpcTurn = lazyRpcByStep.get(idx)
    if (rpcTurn) {
      if (rpcTurn.messageId) {
        if (seenLocalMsgIds.has(rpcTurn.messageId)) continue
        seenLocalMsgIds.add(rpcTurn.messageId)
      }
      events.push(rpcTurn)
      continue
    }

    // Fallback 2: transcript.jsonl
    if (lazyTranscriptByStep === null) {
      if (transcriptPath) {
        const parsedTr = await parseAgyTranscriptByStep(
          transcriptPath,
          sourceId,
          fallbackTs,
          dynamicEnumMap,
          modelHint
        ).catch(() => ({ createdAtMs: null, byStep: new Map<number, ScannedUsageEvent>() }))
        lazyTranscriptByStep = parsedTr.byStep
      } else {
        lazyTranscriptByStep = new Map()
      }
    }
    const trTurn = lazyTranscriptByStep.get(idx)
    if (trTurn) {
      events.push(trTurn)
    }
  }

  return { createdAtMs, events }
}

// ---------------------------------------------------------------------------
// Codex Rollout Parser (aligned with cockpit-tools/codex_session_usage.rs)
// ---------------------------------------------------------------------------

interface CodexCounters {
  input: number
  cachedInput: number
  cacheWrite: number
  output: number
  reasoningOutput: number
  total: number
  hasAnyField: boolean
}

function readCodexCounters(raw: unknown): CodexCounters | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const hasAnyField =
    'input_tokens' in r ||
    'cached_input_tokens' in r ||
    'cache_read_input_tokens' in r ||
    'cache_write_input_tokens' in r ||
    'output_tokens' in r ||
    'reasoning_output_tokens' in r ||
    'total_tokens' in r
  if (!hasAnyField) return null
  return {
    input: toSafeNonNegInt(r.input_tokens),
    cachedInput: toSafeNonNegInt(r.cached_input_tokens ?? r.cache_read_input_tokens),
    cacheWrite: toSafeNonNegInt(r.cache_write_input_tokens),
    output: toSafeNonNegInt(r.output_tokens),
    reasoningOutput: toSafeNonNegInt(r.reasoning_output_tokens),
    total: toSafeNonNegInt(r.total_tokens),
    hasAnyField
  }
}

function isCodexSyntheticOverwrite(v: CodexCounters): boolean {
  return (
    v.total > 0 &&
    v.input === 0 &&
    v.cachedInput === 0 &&
    v.cacheWrite === 0 &&
    v.output === 0 &&
    v.reasoningOutput === 0
  )
}

function buildCodexSignature(
  total: CodexCounters | null,
  last: CodexCounters | null
): string | null {
  if (!total && !last) return null
  const fmt = (c: CodexCounters | null) =>
    c ? `${c.input},${c.cachedInput},${c.output},${c.reasoningOutput},${c.total}` : '-'
  return `${fmt(total)}|${fmt(last)}`
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function extractCodexFilenameUuids(filePath: string): {
  leafThreadId: string | null
  continuationRootId: string | null
} {
  const base = path.basename(filePath).replace(/\.jsonl(\.zst)?$/i, '')
  const contMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    base
  )
  if (contMatch) {
    return {
      continuationRootId: contMatch[1]!.toLowerCase(),
      leafThreadId: contMatch[2]!.toLowerCase()
    }
  }
  const tailMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)
  return {
    continuationRootId: null,
    leafThreadId: tailMatch ? tailMatch[1]!.toLowerCase() : null
  }
}

interface ParsedCodexRollout {
  threadId: string | null
  parentId: string | null
  parentResolution: 'none' | 'parent' | 'paginated' | 'continuation'
  workspace: DecodedWorkspace
  createdAtMs: number | null
  latestTurnMs: number | null
  events: ScannedUsageEvent[]
}

async function parseCodexRolloutFile(
  filePath: string,
  fallbackTs: number
): Promise<ParsedCodexRollout> {
  const events: ScannedUsageEvent[] = []
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  const { leafThreadId, continuationRootId } = extractCodexFilenameUuids(filePath)
  let rootMetaSeen = false
  let threadId: string | null = leafThreadId
  let parentId: string | null = null
  let parentResolution: 'none' | 'parent' | 'paginated' | 'continuation' = 'none'
  let workspace: DecodedWorkspace = decodeWorkspaceUris('')
  let createdAtMs: number | null = null
  let latestTurnMs: number | null = null

  let currentModel = 'default'
  let highWater: { input: number; cachedInput: number; cacheWrite: number; output: number; reasoningOutput: number } | null = null
  const lastSigBySource = new Map<string, string>()
  let previousSig: string | null = null
  let eventIndex = 0

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue
      const isEventMsg = line.includes('"event_msg"')
      const isTurnContext = line.includes('"turn_context"')
      const isSessionMeta = line.includes('"session_meta"')
      if (!isEventMsg && !isTurnContext && !isSessionMeta) continue
      if (isEventMsg && !line.includes('"token_count"')) continue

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

      if (type === 'session_meta' && !rootMetaSeen) {
        rootMetaSeen = true
        const tsParsed = parseAntigravityTimestampMs(obj.timestamp)
        if (tsParsed !== null) createdAtMs = tsParsed

        if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
          workspace = decodeWorkspaceUris(payload.cwd)
        }
        if (typeof payload.model === 'string' && payload.model.trim()) {
          currentModel = normalizeCodexModel(payload.model)
        }

        const metaIdRaw = payload.id ?? payload.thread_id ?? payload.threadId
        const metaId =
          typeof metaIdRaw === 'string' && metaIdRaw.trim() ? metaIdRaw.trim().toLowerCase() : null
        if (!threadId && metaId) {
          threadId = metaId
        }

        const forkedFrom =
          typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim()
            ? payload.forked_from_id.trim().toLowerCase()
            : null
        const sourceObj =
          payload.source && typeof payload.source === 'object'
            ? (payload.source as Record<string, unknown>)
            : null
        const subagentObj =
          sourceObj?.subagent && typeof sourceObj.subagent === 'object'
            ? (sourceObj.subagent as Record<string, unknown>)
            : null
        const spawnObj =
          subagentObj?.thread_spawn && typeof subagentObj.thread_spawn === 'object'
            ? (subagentObj.thread_spawn as Record<string, unknown>)
            : null
        const spawnedFrom =
          typeof spawnObj?.parent_thread_id === 'string' && spawnObj.parent_thread_id.trim()
            ? spawnObj.parent_thread_id.trim().toLowerCase()
            : null

        const explicitParent = forkedFrom ?? spawnedFrom
        if (explicitParent && UUID_RE.test(explicitParent) && explicitParent !== threadId) {
          parentId = explicitParent
          const historyBase =
            payload.history_base && typeof payload.history_base === 'object'
              ? (payload.history_base as Record<string, unknown>)
              : null
          if (
            payload.history_mode === 'paginated' &&
            typeof historyBase?.thread_id === 'string' &&
            historyBase.thread_id.toLowerCase() === explicitParent
          ) {
            parentResolution = 'paginated'
          } else {
            parentResolution = 'parent'
          }
        } else if (continuationRootId && metaId === continuationRootId && leafThreadId !== metaId) {
          parentId = continuationRootId
          parentResolution = 'continuation'
        }
        continue
      }

      if (type === 'turn_context') {
        const infoObj =
          payload.info && typeof payload.info === 'object'
            ? (payload.info as Record<string, unknown>)
            : null
        const m = payload.model ?? infoObj?.model
        if (typeof m === 'string' && m.trim()) {
          currentModel = normalizeCodexModel(m)
        }
        continue
      }

      if (type !== 'event_msg' || payload.type !== 'token_count') continue
      const info =
        payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
          ? (payload.info as Record<string, unknown>)
          : null
      if (!info) continue

      const modelRaw = info.model ?? info.model_name ?? payload.model
      if (typeof modelRaw === 'string' && modelRaw.trim()) {
        currentModel = normalizeCodexModel(modelRaw)
      }

      const totalVec = readCodexCounters(info.total_token_usage)
      const lastVec = readCodexCounters(info.last_token_usage)
      if (!totalVec && !lastVec) continue

      // Ignore synthetic context-window-exceeded scalar overwrite (`total > 0`, all components 0)
      if (
        (totalVec && isCodexSyntheticOverwrite(totalVec)) ||
        (!totalVec && lastVec && isCodexSyntheticOverwrite(lastVec))
      ) {
        continue
      }

      const sig = buildCodexSignature(totalVec, lastVec)
      if (!sig) continue

      const rateLimits =
        payload.rate_limits && typeof payload.rate_limits === 'object'
          ? (payload.rate_limits as Record<string, unknown>)
          : null
      const snapshotSource =
        typeof rateLimits?.limit_id === 'string' && rateLimits.limit_id.trim()
          ? rateLimits.limit_id.trim()
          : '__default__'

      const hasTotal = totalVec !== null
      const isDuplicate =
        hasTotal &&
        (lastSigBySource.get(snapshotSource) === sig || previousSig === sig)

      if (hasTotal) {
        if (lastSigBySource.size < 1024 || lastSigBySource.has(snapshotSource)) {
          lastSigBySource.set(snapshotSource, sig)
        }
      }
      previousSig = sig

      let deltaInput = 0
      let deltaCachedRead = 0
      let deltaCacheWrite = 0
      let deltaOutput = 0
      let deltaReasoning = 0

      if (!isDuplicate) {
        if (lastVec && !isCodexSyntheticOverwrite(lastVec)) {
          deltaInput = lastVec.input
          deltaCachedRead = lastVec.cachedInput
          deltaCacheWrite = lastVec.cacheWrite
          deltaOutput = lastVec.output
          deltaReasoning = lastVec.reasoningOutput
        } else if (totalVec) {
          if (parentResolution === 'paginated' && highWater === null) {
            // Ancestor baseline only on paginated fork
          } else if (highWater === null) {
            deltaInput = totalVec.input
            deltaCachedRead = totalVec.cachedInput
            deltaCacheWrite = totalVec.cacheWrite
            deltaOutput = totalVec.output
            deltaReasoning = totalVec.reasoningOutput
          } else {
            deltaInput = Math.max(0, totalVec.input - highWater.input)
            deltaCachedRead = Math.max(0, totalVec.cachedInput - highWater.cachedInput)
            deltaCacheWrite = Math.max(0, totalVec.cacheWrite - highWater.cacheWrite)
            deltaOutput = Math.max(0, totalVec.output - highWater.output)
            deltaReasoning = Math.max(0, totalVec.reasoningOutput - highWater.reasoningOutput)
          }
        }
      }

      if (totalVec) {
        if (highWater === null) {
          highWater = {
            input: totalVec.input,
            cachedInput: totalVec.cachedInput,
            cacheWrite: totalVec.cacheWrite,
            output: totalVec.output,
            reasoningOutput: totalVec.reasoningOutput
          }
        } else {
          highWater.input = Math.max(highWater.input, totalVec.input)
          highWater.cachedInput = Math.max(highWater.cachedInput, totalVec.cachedInput)
          highWater.cacheWrite = Math.max(highWater.cacheWrite, totalVec.cacheWrite)
          highWater.output = Math.max(highWater.output, totalVec.output)
          highWater.reasoningOutput = Math.max(highWater.reasoningOutput, totalVec.reasoningOutput)
        }
      }

      deltaCachedRead = Math.min(deltaCachedRead, deltaInput)
      const totalTokens = deltaInput + deltaOutput
      if (totalTokens <= 0) continue

      eventIndex += 1
      const ts = parseAntigravityTimestampMs(obj.timestamp) ?? fallbackTs
      if (createdAtMs === null) createdAtMs = ts
      if (latestTurnMs === null || ts > latestTurnMs) latestTurnMs = ts

      const dedupKey = `codex-cli|${threadId ?? filePath}|${eventIndex}|${ts}|${currentModel}|${sig}`
      events.push({
        ts,
        model: currentModel,
        displayName: currentModel,
        inputTokens: deltaInput,
        outputTokens: deltaOutput,
        cachedReadTokens: deltaCachedRead,
        cachedWriteTokens: deltaCacheWrite,
        reasoningTokens: deltaReasoning,
        totalTokens,
        messageId: null,
        dedupKey,
        codexSig: sig
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  return {
    threadId,
    parentId,
    parentResolution,
    workspace,
    createdAtMs,
    latestTurnMs,
    events
  }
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
 * Pure Node.js, strictly read-only local telemetry scanner aligned with `jlcodes99/cockpit-tools`:
 * - Antigravity (`agy-cli`, `agy-desktop`): reads `conversations/<id>.db` (SQLite + Protobuf) primary,
 *   `conversation_summaries.db` (projects & ancestry), RPC cache, and `transcript.jsonl` fallback;
 *   deduplicates forked turns across conversations via Protobuf `message_id`.
 * - Codex (`codex-cli`): reads `sessions/` + `archived_sessions/`, `last_token_usage`-first with
 *   `(total, last)` snapshot signature dedup, parent fork replay prefix skipping, and `cwd` projects.
 * - Zero Electron imports; zero writes to user repositories or `patchbay.db`.
 */
export class LocalUsageScannerService {
  private readonly roots: Record<LocalUsageSourceId, string>
  private readonly now: () => number
  private readonly cacheFilePath: string | null
  private readonly convCache = new Map<string, CachedConvEntry>()
  private diskCacheLoaded = false
  private diskCacheLoadPromise: Promise<void> | null = null

  constructor(options: LocalUsageScannerOptions = {}) {
    const defaults = defaultRoots()
    this.roots = {
      'agy-cli': options.roots?.['agy-cli'] ?? defaults['agy-cli'],
      'agy-desktop': options.roots?.['agy-desktop'] ?? defaults['agy-desktop'],
      'codex-cli': options.roots?.['codex-cli'] ?? defaults['codex-cli']
    }
    this.now = options.now ?? (() => Date.now())
    this.cacheFilePath = options.cacheFilePath ?? null
  }

  clearCache(): void {
    this.convCache.clear()
    if (this.cacheFilePath) {
      fs.promises.unlink(this.cacheFilePath).catch(() => {})
    }
  }

  private async ensureDiskCacheLoadedAsync(): Promise<void> {
    if (this.diskCacheLoaded || !this.cacheFilePath) return
    if (this.diskCacheLoadPromise) {
      await this.diskCacheLoadPromise
      return
    }
    const filePath = this.cacheFilePath
    let loadTask: Promise<void> | null = null
    loadTask = (async () => {
      try {
        const raw = await fs.promises.readFile(filePath, 'utf8')
        const parsed = JSON.parse(raw) as DiskCachePayload
        if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
          return
        }
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (!entry || typeof entry.fp !== 'string' || !Array.isArray(entry.e)) continue
          const events: ScannedUsageEvent[] = entry.e.map((t) => ({
            ts: t[0],
            model: t[1],
            displayName: t[2],
            inputTokens: t[3],
            outputTokens: t[4],
            cachedReadTokens: t[5],
            cachedWriteTokens: t[6],
            reasoningTokens: t[7],
            totalTokens: t[8],
            messageId: t[9],
            dedupKey: t[10],
            ...(t[11] ? { codexSig: t[11] } : {})
          }))
          this.putCache(key, {
            fingerprint: entry.fp,
            createdAtMs: entry.c,
            latestTurnMs: entry.l,
            projectKey: entry.pk,
            projectName: entry.pn,
            projectPath: entry.pp,
            codexParentId: entry.cp,
            codexThreadId: entry.ct,
            codexParentResolution: entry.cr,
            hasDbSource: Boolean(entry.db),
            events
          })
        }
      } catch {
        // Missing or corrupt cache is safely discarded
      } finally {
        this.diskCacheLoaded = true
        if (this.diskCacheLoadPromise === loadTask) {
          this.diskCacheLoadPromise = null
        }
      }
    })()
    this.diskCacheLoadPromise = loadTask
    await loadTask
  }

  private async persistDiskCacheAsync(): Promise<void> {
    if (!this.cacheFilePath) return
    let tmpPath: string | null = null
    try {
      const dir = path.dirname(this.cacheFilePath)
      await fs.promises.mkdir(dir, { recursive: true })
      const entries: Record<string, DiskCacheEntry> = {}
      for (const [key, val] of this.convCache.entries()) {
        entries[key] = {
          fp: val.fingerprint,
          c: val.createdAtMs,
          l: val.latestTurnMs,
          ...(val.projectKey ? { pk: val.projectKey } : {}),
          ...(val.projectName ? { pn: val.projectName } : {}),
          ...(val.projectPath ? { pp: val.projectPath } : {}),
          ...(val.codexParentId ? { cp: val.codexParentId } : {}),
          ...(val.codexThreadId ? { ct: val.codexThreadId } : {}),
          ...(val.codexParentResolution ? { cr: val.codexParentResolution } : {}),
          db: val.hasDbSource,
          e: val.events.map((ev) =>
            ev.codexSig
              ? [
                  ev.ts,
                  ev.model,
                  ev.displayName,
                  ev.inputTokens,
                  ev.outputTokens,
                  ev.cachedReadTokens,
                  ev.cachedWriteTokens,
                  ev.reasoningTokens,
                  ev.totalTokens,
                  ev.messageId,
                  ev.dedupKey,
                  ev.codexSig
                ]
              : [
                  ev.ts,
                  ev.model,
                  ev.displayName,
                  ev.inputTokens,
                  ev.outputTokens,
                  ev.cachedReadTokens,
                  ev.cachedWriteTokens,
                  ev.reasoningTokens,
                  ev.totalTokens,
                  ev.messageId,
                  ev.dedupKey
                ]
          )
        }
      }
      const payload: DiskCachePayload = { version: 1, entries }
      const candidateTmpPath = `${this.cacheFilePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      tmpPath = candidateTmpPath
      await fs.promises.writeFile(candidateTmpPath, JSON.stringify(payload), 'utf8')
      let lastRenameErr: unknown = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fs.promises.rename(candidateTmpPath, this.cacheFilePath)
          tmpPath = null
          lastRenameErr = null
          break
        } catch (err) {
          lastRenameErr = err
          const code = (err as NodeJS.ErrnoException)?.code
          if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'EEXIST') {
            await new Promise((r) => setTimeout(r, 25 * (attempt + 1)))
            continue
          }
          break
        }
      }
      if (lastRenameErr) {
        throw lastRenameErr
      }
    } catch {
      // Cache persistence is best-effort
    } finally {
      if (tmpPath) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
      }
    }
  }

  private scanQueue: Promise<unknown> = Promise.resolve()

  scan(query: LocalGlobalUsageQuery = {}): Promise<LocalGlobalUsageResult> {
    const run = this.scanQueue.then(
      () => this.scanInternal(query),
      () => this.scanInternal(query)
    )
    this.scanQueue = run.catch(() => {})
    return run
  }

  private async scanInternal(query: LocalGlobalUsageQuery = {}): Promise<LocalGlobalUsageResult> {
    const startedAt = this.now()
    if (query.forceRescan) {
      this.convCache.clear()
      this.diskCacheLoaded = true
    } else {
      await this.ensureDiskCacheLoadedAsync()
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
    const granularity: UsageTimeGranularity =
      query.granularity === 'hour' || query.granularity === 'week' ? query.granularity : 'day'
    const tzOffsetMinutes =
      typeof query.tzOffsetMinutes === 'number' &&
      Number.isFinite(query.tzOffsetMinutes) &&
      Math.abs(query.tzOffsetMinutes) <= 840
        ? Math.round(query.tzOffsetMinutes)
        : null
    const projectFilter =
      typeof query.projectKey === 'string' && query.projectKey.trim()
        ? query.projectKey.trim()
        : null
    const modelFilter =
      typeof query.model === 'string' && query.model.trim() ? query.model.trim() : null
    const engineFilter =
      query.engine === 'agy' || query.engine === 'codex' || query.engine === 'workbuddy'
        ? query.engine
        : null

    let cacheDirty = false
    const sourceStatsMap = new Map<
      LocalUsageSourceId,
      {
        available: boolean
        rootPath: string
        skippedFiles: number
        sessionCount: number
        eventCount: number
        deduplicatedCount: number
        totals: UsageTotals
      }
    >()

    const agyConversationsById = new Map<string, ScannedConversationRecord>()
    const codexConversations: ScannedConversationRecord[] = []

    for (const sourceId of activeSources) {
      const configuredRoot = this.roots[sourceId]
      const state = {
        available: false,
        rootPath: configuredRoot,
        skippedFiles: 0,
        sessionCount: 0,
        eventCount: 0,
        deduplicatedCount: 0,
        totals: emptyTotals()
      }
      sourceStatsMap.set(sourceId, state)

      if (sourceId === 'codex-cli') {
        const res = await this.scanCodexSource(configuredRoot, fromTs)
        state.available = res.available
        state.skippedFiles = res.skippedFiles
        if (res.cacheDirty) cacheDirty = true
        for (const rec of res.records) {
          codexConversations.push(rec)
        }
      } else {
        const res = await this.scanAgySource(sourceId, configuredRoot, fromTs)
        state.available = res.available
        state.skippedFiles = res.skippedFiles
        if (res.cacheDirty) cacheDirty = true
        for (const rec of res.records) {
          // Companion merge (matching cockpit-tools audit.rs): if same conversation ID exists in
          // both Desktop and CLI roots, keep the copy with richer evidence instead of double-counting.
          const existing = agyConversationsById.get(rec.conversationId)
          if (!existing || compareAgyEvidence(rec, existing) > 0) {
            agyConversationsById.set(rec.conversationId, rec)
          }
        }
      }
    }

    if (cacheDirty) {
      await this.persistDiskCacheAsync()
    }

    // Order Antigravity conversations in deterministic ancestry/age order before global message_id dedup
    const orderedAgy = [...agyConversationsById.values()].sort((a, b) => {
      const depthA = Math.max(a.nestingDepth, a.parentConversationId ? 1 : 0)
      const depthB = Math.max(b.nestingDepth, b.parentConversationId ? 1 : 0)
      if (depthA !== depthB) return depthA - depthB
      const hasPA = a.parentConversationId ? 1 : 0
      const hasPB = b.parentConversationId ? 1 : 0
      if (hasPA !== hasPB) return hasPA - hasPB
      const cA = a.createdAtMs ?? Number.MAX_SAFE_INTEGER
      const cB = b.createdAtMs ?? Number.MAX_SAFE_INTEGER
      if (cA !== cB) return cA - cB
      const lA = a.latestTurnMs ?? Number.MAX_SAFE_INTEGER
      const lB = b.latestTurnMs ?? Number.MAX_SAFE_INTEGER
      if (lA !== lB) return lA - lB
      return a.conversationId.localeCompare(b.conversationId)
    })

    // Build Codex parent signature index for fork replay prefix skipping
    const codexSigsByThreadId = new Map<string, Set<string>>()
    for (const rec of codexConversations) {
      if (!rec.codexThreadId) continue
      let sigSet = codexSigsByThreadId.get(rec.codexThreadId)
      if (!sigSet) {
        sigSet = new Set<string>()
        codexSigsByThreadId.set(rec.codexThreadId, sigSet)
      }
      for (const ev of rec.events) {
        if (ev.codexSig) sigSet.add(ev.codexSig)
      }
    }

    const allConversations = [...orderedAgy, ...codexConversations]
    const seenAgyMsgIds = new Set<string>()
    const seenFallbackDedupKeys = new Set<string>()

    const grandTotals = emptyTotals()
    let totalDedup = 0
    let totalSessions = 0

    const activeDayKeys = new Set<string>()
    const catalogProjectMap = new Map<
      string,
      { projectKey: string; projectName: string; projectPath: string; sessions: Set<string> }
    >()
    const catalogModelMap = new Map<string, LocalUsageCatalogModelOption>()

    const projectAggMap = new Map<
      string,
      {
        projectKey: string
        projectName: string
        projectPath: string
        sessions: Set<string>
        lastActiveAt: number | null
        totals: UsageTotals
      }
    >()
    const modelAggMap = new Map<
      string,
      {
        engine: EngineId
        model: string
        displayName: string
        sessions: Set<string>
        totals: UsageTotals
      }
    >()
    const trendMap = new Map<
      string,
      { bucketKey: string; bucketStartTs: number; totals: UsageTotals }
    >()

    for (const conv of allConversations) {
      const srcState = sourceStatsMap.get(conv.sourceId)!
      const parentSigSet =
        conv.engine === 'codex' &&
        conv.codexParentId &&
        (conv.codexParentResolution === 'parent' || conv.codexParentResolution === 'continuation')
          ? codexSigsByThreadId.get(conv.codexParentId) ?? null
          : null
      let replayPrefixClosed = false

      let matchedInConv = false
      for (const ev of conv.events) {
        // Codex fork parent replay prefix skipping
        if (parentSigSet && !replayPrefixClosed) {
          if (ev.codexSig && parentSigSet.has(ev.codexSig)) {
            srcState.deduplicatedCount += 1
            totalDedup += 1
            continue
          }
          replayPrefixClosed = true
        }

        // Global cross-fork / cross-root deduplication BEFORE date & dimension filters
        // (matching Cockpit Tools: ownership is determined globally, not per filter slice)
        if (conv.engine === 'agy') {
          if (ev.messageId) {
            if (seenAgyMsgIds.has(ev.messageId)) {
              srcState.deduplicatedCount += 1
              totalDedup += 1
              continue
            }
            seenAgyMsgIds.add(ev.messageId)
          } else {
            if (seenFallbackDedupKeys.has(ev.dedupKey)) {
              srcState.deduplicatedCount += 1
              totalDedup += 1
              continue
            }
            seenFallbackDedupKeys.add(ev.dedupKey)
          }
        } else {
          if (seenFallbackDedupKeys.has(ev.dedupKey)) {
            srcState.deduplicatedCount += 1
            totalDedup += 1
            continue
          }
          seenFallbackDedupKeys.add(ev.dedupKey)
        }

        // Date range filter
        if (fromTs !== null && ev.ts < fromTs) continue
        if (toTs !== null && ev.ts > toTs) continue

        // Record into unfiltered date-window catalog options
        let cp = catalogProjectMap.get(conv.projectKey)
        if (!cp) {
          cp = {
            projectKey: conv.projectKey,
            projectName: conv.projectName,
            projectPath: conv.projectPath,
            sessions: new Set()
          }
          catalogProjectMap.set(conv.projectKey, cp)
        }
        cp.sessions.add(conv.conversationId)

        const modelKey = `${conv.engine}::${ev.model}`
        if (!catalogModelMap.has(modelKey)) {
          catalogModelMap.set(modelKey, {
            engine: conv.engine,
            model: ev.model,
            displayName: ev.displayName
          })
        }

        // Dimension filters
        if (engineFilter && conv.engine !== engineFilter) continue
        if (projectFilter && conv.projectKey !== projectFilter) continue
        if (modelFilter && ev.model !== modelFilter) continue

        matchedInConv = true
        srcState.eventCount += 1
        accumulateTotals(srcState.totals, ev)
        accumulateTotals(grandTotals, ev)

        // Active calendar day tracking (local TZ)
        activeDayKeys.add(resolveTrendBucket(ev.ts, 'day', tzOffsetMinutes).bucketKey)

        // By Project
        let pAcc = projectAggMap.get(conv.projectKey)
        if (!pAcc) {
          pAcc = {
            projectKey: conv.projectKey,
            projectName: conv.projectName,
            projectPath: conv.projectPath,
            sessions: new Set(),
            lastActiveAt: null,
            totals: emptyTotals()
          }
          projectAggMap.set(conv.projectKey, pAcc)
        }
        pAcc.sessions.add(conv.conversationId)
        if (pAcc.lastActiveAt === null || ev.ts > pAcc.lastActiveAt) {
          pAcc.lastActiveAt = ev.ts
        }
        accumulateTotals(pAcc.totals, ev)

        // By Model
        let mAcc = modelAggMap.get(modelKey)
        if (!mAcc) {
          mAcc = {
            engine: conv.engine,
            model: ev.model,
            displayName: ev.displayName,
            sessions: new Set(),
            totals: emptyTotals()
          }
          modelAggMap.set(modelKey, mAcc)
        }
        mAcc.sessions.add(conv.conversationId)
        accumulateTotals(mAcc.totals, ev)

        // Trend bucket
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

      if (matchedInConv) {
        srcState.sessionCount += 1
        totalSessions += 1
      }
    }

    finalizeTotals(grandTotals)

    const sourceSummaries: LocalGlobalUsageSourceSummary[] = activeSources.map((sourceId) => {
      const meta = SOURCE_META[sourceId]
      const st = sourceStatsMap.get(sourceId)!
      finalizeTotals(st.totals)
      return {
        sourceId,
        label: meta.label,
        engine: meta.engine,
        available: st.available,
        rootPath: st.rootPath,
        sessionCount: st.sessionCount,
        eventCount: st.eventCount,
        deduplicatedCount: st.deduplicatedCount,
        skippedFiles: st.skippedFiles,
        totals: st.totals
      }
    })

    const byProject: LocalUsageProjectBreakdown[] = [...projectAggMap.values()]
      .map((item) => {
        finalizeTotals(item.totals)
        const sharePercent =
          grandTotals.totalTokens > 0
            ? round2((item.totals.totalTokens / grandTotals.totalTokens) * 100)
            : 0
        return {
          projectKey: item.projectKey,
          projectName: item.projectName,
          projectPath: item.projectPath,
          sessionCount: item.sessions.size,
          sharePercent,
          lastActiveAt: item.lastActiveAt,
          ...item.totals
        }
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || a.projectName.localeCompare(b.projectName))

    const byModel: UsageEngineModelBreakdown[] = [...modelAggMap.values()]
      .map((item) => {
        finalizeTotals(item.totals)
        const sharePercent =
          grandTotals.totalTokens > 0
            ? round2((item.totals.totalTokens / grandTotals.totalTokens) * 100)
            : 0
        return {
          engine: item.engine,
          model: item.model,
          displayName: item.displayName,
          sessionCount: item.sessions.size,
          sharePercent,
          ...item.totals
        }
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))

    const rawTrend: UsageTrendBucket[] = [...trendMap.values()]
      .sort((a, b) => a.bucketStartTs - b.bucketStartTs)
      .map((entry) => {
        finalizeTotals(entry.totals)
        return {
          bucketKey: entry.bucketKey,
          bucketStartTs: entry.bucketStartTs,
          ...entry.totals
        }
      })

    const trend =
      fromTs !== null && toTs !== null
        ? fillContinuousTrendBuckets(rawTrend, {
            fromTs,
            toTs,
            granularity,
            tzOffsetMinutes
          })
        : rawTrend

    const availableProjects: LocalUsageCatalogProjectOption[] = [...catalogProjectMap.values()]
      .map((p) => ({
        projectKey: p.projectKey,
        projectName: p.projectName,
        projectPath: p.projectPath,
        sessionCount: p.sessions.size
      }))
      .sort((a, b) => b.sessionCount - a.sessionCount || a.projectName.localeCompare(b.projectName))

    const availableModels: LocalUsageCatalogModelOption[] = [...catalogModelMap.values()].sort(
      (a, b) => a.engine.localeCompare(b.engine) || a.displayName.localeCompare(b.displayName)
    )

    const activeDays = activeDayKeys.size
    const avgTokensPerActiveDay =
      activeDays > 0 ? Math.round(grandTotals.totalTokens / activeDays) : 0
    const finishedAt = this.now()

    return {
      query: {
        fromTs,
        toTs,
        sources: activeSources,
        granularity,
        tzOffsetMinutes,
        projectKey: projectFilter,
        model: modelFilter,
        engine: engineFilter
      },
      scannedAt: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      totals: grandTotals,
      deduplicatedEvents: totalDedup,
      sources: sourceSummaries,
      byProject,
      byModel,
      trend,
      activeDays,
      avgTokensPerActiveDay,
      totalSessions,
      availableProjects,
      availableModels
    }
  }

  private async scanAgySource(
    sourceId: LocalUsageSourceId,
    configuredRoot: string,
    fromTs: number | null
  ): Promise<{
    available: boolean
    skippedFiles: number
    cacheDirty: boolean
    records: ScannedConversationRecord[]
  }> {
    const layout = await resolveAgyLayout(configuredRoot)
    if (!layout) {
      return { available: false, skippedFiles: 0, cacheDirty: false, records: [] }
    }

    const { summaries, parentLinks } = layout.summariesDbPath
      ? readConversationSummariesDb(layout.summariesDbPath)
      : { summaries: new Map<string, SummaryDbRow>(), parentLinks: new Map<string, string>() }

    const dynamicEnumMap = new Map<string, string>()
    const rpcSessions = layout.rpcDir
      ? await harvestRpcDynamicEnums(layout.rpcDir, dynamicEnumMap)
      : new Map<string, { usagePath: string; size: number; mtimeMs: number }>()

    // Collect DB + WAL metadata with bounded parallel stat batches (avoids sequential libuv stalls on Windows)
    const dbMap = new Map<
      string,
      { dbPath: string; dbSize: number; dbMtimeMs: number; walSize: number; walMtimeMs: number }
    >()
    const walMap = new Map<string, { size: number; mtimeMs: number }>()
    if (layout.convDir) {
      try {
        const entries = await fs.promises.readdir(layout.convDir, { withFileTypes: true })
        const dbCandidates: Array<{ stem: string; full: string; isWal: boolean }> = []
        for (const entry of entries) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue
          if (entry.name.endsWith('.db-wal')) {
            const stem = entry.name.slice(0, -'.db-wal'.length)
            if (stem) dbCandidates.push({ stem, full: path.join(layout.convDir, entry.name), isWal: true })
          } else if (entry.name.endsWith('.db')) {
            const stem = entry.name.slice(0, -'.db'.length)
            if (stem) dbCandidates.push({ stem, full: path.join(layout.convDir, entry.name), isWal: false })
          }
        }
        const STAT_CONCURRENCY = 64
        for (let i = 0; i < dbCandidates.length; i += STAT_CONCURRENCY) {
          const slice = dbCandidates.slice(i, i + STAT_CONCURRENCY)
          const stats = await Promise.all(slice.map((item) => safeStat(item.full)))
          for (let j = 0; j < slice.length; j += 1) {
            const st = stats[j]
            if (!st) continue
            const item = slice[j]!
            if (item.isWal) {
              walMap.set(item.stem, { size: st.size, mtimeMs: Math.floor(st.mtimeMs) })
            } else {
              dbMap.set(item.stem, {
                dbPath: item.full,
                dbSize: st.size,
                dbMtimeMs: Math.floor(st.mtimeMs),
                walSize: 0,
                walMtimeMs: 0
              })
            }
          }
        }
        for (const [stem, wal] of walMap.entries()) {
          const entry = dbMap.get(stem)
          if (entry) {
            entry.walSize = wal.size
            entry.walMtimeMs = wal.mtimeMs
          }
        }
      } catch {
        // ignore
      }
    }

    // Scan brain directory:
    // - Match cockpit-tools/scanner.rs: only stat `transcript.jsonl` upfront for conversations WITHOUT a `.db` file!
    //   DB-backed conversations resolve their transcript lazily ONLY if a planner step lacks protobuf usage.
    // - Check `swarm/members.json` only for active/recent brain directories (or when no `fromTs` filter is set).
    const transcriptOnlyMap = new Map<string, { trPath: string; size: number; mtimeMs: number }>()
    const swarmWorkers = new Map<string, SwarmWorkerMeta>()
    let brainRealPath: string | null = null
    try {
      brainRealPath = await fs.promises.realpath(layout.brainDir)
      const brainEntries = await fs.promises.readdir(brainRealPath, { withFileTypes: true })
      const brainDirIds: string[] = []
      for (const entry of brainEntries) {
        if (!entry.isDirectory() || !entry.name || entry.name.startsWith('.')) continue
        brainDirIds.push(entry.name)
      }

      const STAT_CONCURRENCY = 64
      // Only check transcript.jsonl upfront for conversations lacking a `.db` file
      const standaloneBrainIds = brainDirIds.filter((cid) => !dbMap.has(cid))
      for (let i = 0; i < standaloneBrainIds.length; i += STAT_CONCURRENCY) {
        const slice = standaloneBrainIds.slice(i, i + STAT_CONCURRENCY)
        await Promise.all(
          slice.map(async (cid) => {
            const trPath = path.join(brainRealPath!, cid, '.system_generated', 'logs', 'transcript.jsonl')
            const st = await safeStat(trPath)
            if (!st || !st.isFile() || st.size <= 0) return
            try {
              const realTr = await fs.promises.realpath(trPath)
              if (isInsideRoot(realTr, brainRealPath!)) {
                transcriptOnlyMap.set(cid, {
                  trPath: realTr,
                  size: st.size,
                  mtimeMs: Math.floor(st.mtimeMs)
                })
              }
            } catch {
              // ignore broken links
            }
          })
        )
      }

      // Check swarm members.json only for directories that could be relevant to the query window
      const swarmCandidates =
        fromTs !== null
          ? brainDirIds.filter((cid) => {
              const dbInfo = dbMap.get(cid)
              if (!dbInfo) return true
              return Math.max(dbInfo.dbMtimeMs, dbInfo.walMtimeMs) >= fromTs - MTIME_SAFETY_MARGIN_MS
            })
          : brainDirIds
      for (let i = 0; i < swarmCandidates.length; i += STAT_CONCURRENCY) {
        const slice = swarmCandidates.slice(i, i + STAT_CONCURRENCY)
        await Promise.all(
          slice.map(async (cid) => {
            const membersPath = path.join(brainRealPath!, cid, '.system_generated', 'swarm', 'members.json')
            const st = await safeStat(membersPath)
            if (!st?.isFile()) return
            const workers = await readSwarmMembersFile(cid, membersPath)
            for (const [wid, wm] of workers) {
              swarmWorkers.set(wid, wm)
            }
          })
        )
      }
    } catch {
      // brain directory missing
    }

    const allIds = new Set<string>()
    for (const id of dbMap.keys()) allIds.add(id)
    for (const id of rpcSessions.keys()) allIds.add(id)
    for (const id of transcriptOnlyMap.keys()) allIds.add(id)

    // Precompute parent & base workspace maps for workspace inheritance
    const parentById = new Map<string, string>()
    const baseWsById = new Map<string, DecodedWorkspace>()
    for (const id of allIds) {
      const sum = summaries.get(id)
      const worker = swarmWorkers.get(id)
      const pid =
        sum?.parentConversationId || parentLinks.get(id) || worker?.coordinatorId || ''
      parentById.set(id, pid)
      baseWsById.set(id, decodeWorkspaceUris(sum?.workspaceUris))
    }

    const sortedIds = [...allIds].sort()
    const records: ScannedConversationRecord[] = []
    let skippedFiles = 0
    let cacheDirty = false

    for (let i = 0; i < sortedIds.length; i += SCAN_BATCH_SIZE) {
      const batch = sortedIds.slice(i, i + SCAN_BATCH_SIZE)
      for (const cid of batch) {
        const dbInfo = dbMap.get(cid)
        const rpcInfo = rpcSessions.get(cid)
        const trInfo = transcriptOnlyMap.get(cid)
        const sum = summaries.get(cid)
        const worker = swarmWorkers.get(cid)

        const dbSize = dbInfo?.dbSize ?? 0
        const dbMtime = dbInfo?.dbMtimeMs ?? 0
        const walSize = dbInfo?.walSize ?? 0
        const walMtime = dbInfo?.walMtimeMs ?? 0
        const rpcSize = rpcInfo?.size ?? 0
        const rpcMtime = rpcInfo?.mtimeMs ?? 0
        const trSize = trInfo?.size ?? 0
        const trMtime = trInfo?.mtimeMs ?? 0

        if (
          dbSize > MAX_SINGLE_FILE_BYTES ||
          rpcSize > MAX_SINGLE_FILE_BYTES ||
          trSize > MAX_SINGLE_FILE_BYTES
        ) {
          skippedFiles += 1
          continue
        }

        const latestFileMtime = Math.max(dbMtime, walMtime, rpcMtime, trMtime)
        const cacheKey = `${sourceId}|${cid}`
        const fingerprint = `${dbSize}:${dbMtime}:${walSize}:${walMtime}:${rpcSize}:${rpcMtime}:${trSize}:${trMtime}`
        const cached = this.convCache.get(cacheKey)

        // Ranged fast-path: skip parsing uncached old files whose latest mtime predates `fromTs`
        if (
          fromTs !== null &&
          (!cached || cached.fingerprint !== fingerprint) &&
          latestFileMtime > 0 &&
          latestFileMtime < fromTs - MTIME_SAFETY_MARGIN_MS
        ) {
          continue
        }

        let entry: CachedConvEntry
        if (cached && cached.fingerprint === fingerprint) {
          entry = cached
        } else {
          const fallbackTs =
            latestFileMtime > 0 ? latestFileMtime : sum?.lastModifiedMs ?? this.now()
          let createdAtMs: number | null = null
          let events: ScannedUsageEvent[] = []
          let hasDbSource = false
          const lazyDbTrPath =
            brainRealPath && dbInfo
              ? path.join(brainRealPath, cid, '.system_generated', 'logs', 'transcript.jsonl')
              : null

          if (dbInfo) {
            try {
              const extracted = await extractAgySqliteConversation(
                dbInfo.dbPath,
                sourceId,
                rpcInfo?.usagePath ?? null,
                lazyDbTrPath,
                fallbackTs,
                dynamicEnumMap,
                worker?.modelHint ?? null
              )
              createdAtMs = extracted.createdAtMs
              events = extracted.events
              hasDbSource = true
            } catch {
              // Fall back to RPC / Transcript if SQLite DB fails to open
            }
          }

          if (!hasDbSource && rpcInfo) {
            try {
              const byStep = await parseRpcUsageJsonlByStep(
                rpcInfo.usagePath,
                fallbackTs,
                dynamicEnumMap,
                worker?.modelHint ?? null
              )
              events = [...byStep.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, ev]) => ev)
              createdAtMs = events[0]?.ts ?? null
            } catch {
              skippedFiles += 1
            }
          } else if (!hasDbSource && trInfo) {
            try {
              const parsedTr = await parseAgyTranscriptByStep(
                trInfo.trPath,
                sourceId,
                fallbackTs,
                dynamicEnumMap,
                worker?.modelHint ?? null
              )
              createdAtMs = parsedTr.createdAtMs
              events = [...parsedTr.byStep.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, ev]) => ev)
            } catch {
              skippedFiles += 1
            }
          }

          let inferredWs: DecodedWorkspace | null = null
          const baseWs = baseWsById.get(cid)
          const wsTrPath = trInfo?.trPath ?? lazyDbTrPath
          if ((!baseWs || baseWs.workspaceKey === UNASSIGNED_WORKSPACE_KEY) && wsTrPath) {
            const wsTrSt = await safeStat(wsTrPath)
            if (wsTrSt?.isFile()) {
              inferredWs = await inferWorkspaceFromTranscript(wsTrPath)
            }
          }

          let latestTurnMs: number | null = null
          for (const ev of events) {
            if (latestTurnMs === null || ev.ts > latestTurnMs) latestTurnMs = ev.ts
          }

          entry = {
            fingerprint,
            createdAtMs,
            latestTurnMs,
            projectKey: inferredWs?.workspaceKey,
            projectName: inferredWs?.workspaceName,
            projectPath: inferredWs?.workspacePath,
            hasDbSource,
            events
          }
          this.putCache(cacheKey, entry)
          cacheDirty = true
        }

        // Resolve workspace: summary -> parent chain inheritance (up to 4 hops) -> inferred from transcript
        let ws = baseWsById.get(cid) ?? decodeWorkspaceUris('')
        if (ws.workspaceKey === UNASSIGNED_WORKSPACE_KEY) {
          let cursor = parentById.get(cid) ?? ''
          for (let hop = 0; hop < 4 && cursor; hop++) {
            const pWs = baseWsById.get(cursor)
            if (pWs && pWs.workspaceKey !== UNASSIGNED_WORKSPACE_KEY) {
              ws = pWs
              break
            }
            cursor = parentById.get(cursor) ?? ''
          }
        }
        if (
          ws.workspaceKey === UNASSIGNED_WORKSPACE_KEY &&
          entry.projectKey &&
          entry.projectKey !== UNASSIGNED_WORKSPACE_KEY
        ) {
          ws = {
            workspaceUri: '',
            workspaceKey: entry.projectKey,
            workspaceName: entry.projectName || UNASSIGNED_WORKSPACE_NAME,
            workspacePath: entry.projectPath || ''
          }
        }

        records.push({
          sourceId,
          engine: 'agy',
          conversationId: cid,
          projectKey: ws.workspaceKey,
          projectName: ws.workspaceName,
          projectPath: ws.workspacePath,
          parentConversationId: parentById.get(cid) ?? '',
          nestingDepth: sum?.nestingDepth ?? 0,
          createdAtMs: entry.createdAtMs,
          latestTurnMs: entry.latestTurnMs ?? sum?.lastModifiedMs ?? null,
          hasDbSource: entry.hasDbSource,
          events: entry.events
        })

        // Yield frequently while reading synchronous SQLite/Protobuf files so Electron main stays responsive.
        if (dbInfo && !cached) {
          await yieldEventLoop()
        }
      }

      if (i + SCAN_BATCH_SIZE < sortedIds.length) {
        await yieldEventLoop()
      }
    }

    return { available: true, skippedFiles, cacheDirty, records }
  }

  private async scanCodexSource(
    configuredRoot: string,
    fromTs: number | null
  ): Promise<{
    available: boolean
    skippedFiles: number
    cacheDirty: boolean
    records: ScannedConversationRecord[]
  }> {
    let rootRealPath: string
    try {
      rootRealPath = await fs.promises.realpath(configuredRoot)
      const st = await fs.promises.stat(rootRealPath)
      if (!st.isDirectory()) {
        return { available: false, skippedFiles: 0, cacheDirty: false, records: [] }
      }
    } catch {
      return { available: false, skippedFiles: 0, cacheDirty: false, records: [] }
    }

    const dirsToScan: string[] = [rootRealPath]
    // Also scan sibling `archived_sessions` when root is `<codexHome>/sessions` (matching cockpit-tools)
    if (path.basename(rootRealPath).toLowerCase() === 'sessions') {
      const archivedCandidate = path.join(path.dirname(rootRealPath), 'archived_sessions')
      try {
        const archivedReal = await fs.promises.realpath(archivedCandidate)
        const st = await fs.promises.stat(archivedReal)
        if (st.isDirectory()) dirsToScan.push(archivedReal)
      } catch {
        // optional
      }
    }

    const files: string[] = []
    for (const dir of dirsToScan) {
      const found = await collectCodexRolloutFiles(dir, dir)
      for (const f of found) files.push(f)
    }

    const records: ScannedConversationRecord[] = []
    let skippedFiles = 0
    let cacheDirty = false
    const deferredFiles: Array<{
      filePath: string
      mtimeMs: number
      cacheKey: string
      fingerprint: string
    }> = []

    const pushCodexRecord = (filePath: string, entry: CachedConvEntry): void => {
      records.push({
        sourceId: 'codex-cli',
        engine: 'codex',
        conversationId: entry.codexThreadId ?? filePath,
        projectKey: entry.projectKey || UNASSIGNED_WORKSPACE_KEY,
        projectName: entry.projectName || UNASSIGNED_WORKSPACE_NAME,
        projectPath: entry.projectPath || '',
        parentConversationId: entry.codexParentId ?? '',
        nestingDepth: entry.codexParentId ? 1 : 0,
        createdAtMs: entry.createdAtMs,
        latestTurnMs: entry.latestTurnMs,
        hasDbSource: false,
        events: entry.events,
        codexParentId: entry.codexParentId,
        codexThreadId: entry.codexThreadId,
        codexParentResolution: entry.codexParentResolution
      })
    }

    const loadCodexFileEntry = async (
      filePath: string,
      mtimeMs: number,
      cacheKey: string,
      fingerprint: string
    ): Promise<CachedConvEntry | null> => {
      const cached = this.convCache.get(cacheKey)
      if (cached && cached.fingerprint === fingerprint) {
        return cached
      }
      try {
        const parsed = await parseCodexRolloutFile(filePath, mtimeMs)
        const entry: CachedConvEntry = {
          fingerprint,
          createdAtMs: parsed.createdAtMs,
          latestTurnMs: parsed.latestTurnMs,
          projectKey: parsed.workspace.workspaceKey,
          projectName: parsed.workspace.workspaceName,
          projectPath: parsed.workspace.workspacePath,
          codexParentId: parsed.parentId,
          codexThreadId: parsed.threadId,
          codexParentResolution: parsed.parentResolution,
          hasDbSource: false,
          events: parsed.events
        }
        this.putCache(cacheKey, entry)
        cacheDirty = true
        return entry
      } catch {
        skippedFiles += 1
        return null
      }
    }

    for (let i = 0; i < files.length; i += SCAN_BATCH_SIZE) {
      const batch = files.slice(i, i + SCAN_BATCH_SIZE)
      for (const filePath of batch) {
        const st = await safeStat(filePath)
        if (!st || !st.isFile() || st.size > MAX_SINGLE_FILE_BYTES) {
          skippedFiles += 1
          continue
        }

        const mtimeMs = Math.floor(st.mtimeMs)
        const cacheKey = `codex-cli|${filePath}`
        const fingerprint = `${st.size}:${mtimeMs}`
        const cached = this.convCache.get(cacheKey)

        if (
          fromTs !== null &&
          (!cached || cached.fingerprint !== fingerprint) &&
          mtimeMs < fromTs - MTIME_SAFETY_MARGIN_MS
        ) {
          deferredFiles.push({ filePath, mtimeMs, cacheKey, fingerprint })
          continue
        }

        const entry = await loadCodexFileEntry(filePath, mtimeMs, cacheKey, fingerprint)
        if (!entry) continue
        pushCodexRecord(filePath, entry)
      }

      if (i + SCAN_BATCH_SIZE < files.length) {
        await yieldEventLoop()
      }
    }

    // Preserve global fork prefix deduplication when date filtering skipped older parent rollouts:
    // selectively hydrate deferred parent files referenced by recently active forked threads.
    if (deferredFiles.length > 0 && records.length > 0) {
      const loadedThreadIds = new Set<string>()
      const pendingParentIds = new Set<string>()
      for (const rec of records) {
        if (rec.codexThreadId) loadedThreadIds.add(rec.codexThreadId)
      }
      for (const rec of records) {
        if (rec.codexParentId && !loadedThreadIds.has(rec.codexParentId)) {
          pendingParentIds.add(rec.codexParentId)
        }
      }

      const consumedDeferred = new Set<string>()
      while (pendingParentIds.size > 0) {
        const wanted = [...pendingParentIds]
        pendingParentIds.clear()

        // Fast pass: match Codex rollout filenames that contain the parent thread UUID
        const matchedByName = deferredFiles.filter(
          (item) =>
            !consumedDeferred.has(item.filePath) &&
            wanted.some((pid) => item.filePath.includes(pid))
        )
        const candidates =
          matchedByName.length > 0
            ? matchedByName
            : deferredFiles.filter((item) => !consumedDeferred.has(item.filePath))
        if (candidates.length === 0) break

        let resolvedAny = false
        for (let idx = 0; idx < candidates.length; idx += 1) {
          const item = candidates[idx]!
          consumedDeferred.add(item.filePath)
          const entry = await loadCodexFileEntry(
            item.filePath,
            item.mtimeMs,
            item.cacheKey,
            item.fingerprint
          )
          if (!entry) continue
          pushCodexRecord(item.filePath, entry)
          if (entry.codexThreadId) {
            loadedThreadIds.add(entry.codexThreadId)
            if (wanted.includes(entry.codexThreadId)) {
              resolvedAny = true
            }
          }
          if (entry.codexParentId && !loadedThreadIds.has(entry.codexParentId)) {
            pendingParentIds.add(entry.codexParentId)
          }
          if (idx > 0 && idx % SCAN_BATCH_SIZE === 0) {
            await yieldEventLoop()
          }
          if (wanted.every((pid) => loadedThreadIds.has(pid))) {
            break
          }
        }
        if (!resolvedAny) break
      }
    }

    return { available: true, skippedFiles, cacheDirty, records }
  }

  private putCache(key: string, entry: CachedConvEntry): void {
    if (this.convCache.has(key)) {
      this.convCache.delete(key)
    } else if (this.convCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.convCache.keys().next().value
      if (oldestKey !== undefined) {
        this.convCache.delete(oldestKey)
      }
    }
    this.convCache.set(key, entry)
  }
}

function compareAgyEvidence(a: ScannedConversationRecord, b: ScannedConversationRecord): number {
  if (a.events.length !== b.events.length) return a.events.length - b.events.length
  if (a.hasDbSource !== b.hasDbSource) return a.hasDbSource ? 1 : -1
  const aWs = a.projectKey !== UNASSIGNED_WORKSPACE_KEY ? 1 : 0
  const bWs = b.projectKey !== UNASSIGNED_WORKSPACE_KEY ? 1 : 0
  return aWs - bWs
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

export { formatModelDisplayName }
