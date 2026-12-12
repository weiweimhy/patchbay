import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { EngineId } from '@shared/events'
import { asRecordOrNull as asRecord } from '@shared/runtimeGuards'
import type {
  ChatMessage,
  CliHistoryCandidate,
  CliHistoryCleanupStats,
  CliHistoryImportInput,
  CliHistoryImportedItemResult,
  CliHistoryImportResult,
  CliHistoryScanInput,
  CliHistoryScanResult,
  CliHistoryScanSkippedItem,
  CliHistorySourceFormat,
  Project
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import { stripUtf8Bom } from '../files/FileTreeService'
import type { SessionMessageStore } from '../services/SessionMessageStore'
import { mapWithConcurrency, pathExists } from '../utils/asyncFs'

const CLI_HISTORY_META_CONCURRENCY = 16
const CLI_HISTORY_PARSE_CONCURRENCY = 8

export const DEFAULT_CLI_HISTORY_MAX_FILE_BYTES = 20 * 1024 * 1024 // 20 MB
export const DEFAULT_CLI_HISTORY_MAX_SCAN_DEPTH = 6
export const DEFAULT_CLI_HISTORY_MAX_SCAN_FILES = 500
export const IMPORTED_SESSION_TAG = 'imported'

const CREDENTIAL_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker'])

const CREDENTIAL_EXACT_FILENAMES = new Set([
  'auth.json',
  'oauth_creds.json',
  'cookies.txt',
  'cookies.sqlite',
  'credentials.json',
  'application_default_credentials.json',
  'token.json',
  'tokens.json',
  'secret.json',
  'secrets.json',
  'keychain.json',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_ecdsa.pub',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials'
])

const CREDENTIAL_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^auth[._-].+\.json$/i,
  /^oauth[._-].+\.json$/i,
  /\.(?:pem|key|p12|pfx|ppk|jks|keystore|kdbx|crt|cer|der)$/i
]

const SYSTEM_REMINDER_OPEN_RE =
  /<(system[-_]reminder|system[-_]instruction|system[-_]message)(?=\s|>|\/)(?:[^>]*)>/gi

const ENVIRONMENT_CONTEXT_OPEN_RE =
  /<(environment_context|user_information|user_rules|additional_metadata|cli_overrides|permissions\s+instructions|collaboration_mode|instructions|agents\.md|user_settings_change|identity|artifacts|conversation_transcript|guidelines|communication_style|slash_commands|messaging|subagents|rule\[[^\]]+\])(?=\s|>|\/)(?:[^>]*)>/gi

const ENVIRONMENT_CONTEXT_UNCLOSED_TAIL_TAGS = new Set([
  'environment_context',
  'user_information',
  'user_rules',
  'additional_metadata',
  'cli_overrides',
  'user_settings_change',
  'identity',
  'artifacts'
])

const COMPACTION_XML_OPEN_RE =
  /<(compaction|compaction_summary|context_compaction)(?=\s|>|\/)(?:[^>]*)>/gi

const TOOL_SCHEMA_XML_OPEN_RE =
  /<(tools|available_skills|skills|function_declarations|tool_definitions|tool_schemas)(?=\s|>|\/)(?:[^>]*)>/gi

const USER_REQUEST_TAG_RE = /<\/?USER_REQUEST>/gi

const MAX_EMBEDDED_JSON_BLOCK_CHARS = 512_000
const MAX_EMBEDDED_JSON_TOTAL_SCAN_CHARS = 2_000_000

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripBalancedXmlBlocks(
  input: string,
  openReTemplate: RegExp,
  onStrip: () => void,
  unclosedTailTest?: (tagLower: string) => boolean
): string {
  const outParts: string[] = []
  let cursor = 0
  const openRe = new RegExp(openReTemplate.source, 'gi')

  while (cursor < input.length) {
    openRe.lastIndex = cursor
    const openMatch = openRe.exec(input)
    if (!openMatch) {
      outParts.push(input.slice(cursor))
      break
    }

    const openStart = openMatch.index
    const openEnd = openRe.lastIndex
    const rawTagName = openMatch[1]!
    const tagLower = rawTagName.toLowerCase()

    if (openMatch[0].endsWith('/>')) {
      outParts.push(input.slice(cursor, openStart))
      onStrip()
      cursor = openEnd
      continue
    }

    const tagPattern = escapeRegExpLiteral(rawTagName).replace(/\s+/g, '\\s+')
    const pairRe = new RegExp(`<(?:${tagPattern}(?=[\\s>/])[^>]*>|\\/${tagPattern}\\s*>)`, 'gi')
    pairRe.lastIndex = openEnd

    let depth = 1
    let closeEnd = -1
    let m: RegExpExecArray | null
    while ((m = pairRe.exec(input)) !== null) {
      const token = m[0]
      if (token.startsWith('</')) {
        depth -= 1
        if (depth === 0) {
          closeEnd = pairRe.lastIndex
          break
        }
      } else if (!token.endsWith('/>')) {
        depth += 1
      }
    }

    if (closeEnd !== -1) {
      outParts.push(input.slice(cursor, openStart))
      onStrip()
      cursor = closeEnd
      continue
    }

    if (unclosedTailTest?.(tagLower)) {
      outParts.push(input.slice(cursor, openStart))
      onStrip()
      cursor = input.length
      break
    }

    outParts.push(input.slice(cursor, openEnd))
    cursor = openEnd
  }

  return outParts.join('')
}

const CWD_TAG_RE = /<cwd>\s*([^<\r\n]+?)\s*<\/cwd>/i
const WORKSPACE_LINE_RE = /Active\s+Workspaces?:\s*\r?\n\s*-\s*([^\r\n]+)/i
const COMMAND_WORKDIR_LINE_RE = /Command\s+Working\s+Directory:\s*([^\r\n]+)/i

export interface CliHistoryDefaultRoot {
  path: string
  engineHint: EngineId
}

export interface CliHistoryImportServiceOptions {
  homeDir?: string
  appDataDir?: string | null
  defaultRoots?: CliHistoryDefaultRoot[]
  maxFileBytes?: number
  maxScanDepth?: number
  maxScanFiles?: number
  now?: () => number
}

export interface ParsedImportedMessage {
  role: 'user' | 'assistant'
  content: string
  thinking?: string
  createdAt: number
}

export interface ParsedCliHistoryFile {
  importSourceHash: string
  engine: EngineId
  sourceFormat: CliHistorySourceFormat
  sourcePath: string
  fileName: string
  fileSizeBytes: number
  externalSessionId: string | null
  title: string
  previewText: string
  cwd: string | null
  model: string | null
  startedAt: number
  updatedAt: number
  messages: ParsedImportedMessage[]
  cleanupStats: CliHistoryCleanupStats
}

export function createEmptyCleanupStats(): CliHistoryCleanupStats {
  return {
    strippedSystemReminders: 0,
    strippedEnvironmentContexts: 0,
    strippedCompactionBlocks: 0,
    strippedToolSchemaBlocks: 0,
    droppedNoiseRecords: 0
  }
}

export function mergeCleanupStats(
  target: CliHistoryCleanupStats,
  delta: CliHistoryCleanupStats
): CliHistoryCleanupStats {
  target.strippedSystemReminders += delta.strippedSystemReminders
  target.strippedEnvironmentContexts += delta.strippedEnvironmentContexts
  target.strippedCompactionBlocks += delta.strippedCompactionBlocks
  target.strippedToolSchemaBlocks += delta.strippedToolSchemaBlocks
  target.droppedNoiseRecords += delta.droppedNoiseRecords
  return target
}

/**
 * Strictly checks whether a path refers to a credential / secret / key file or sensitive directory.
 * Checked BEFORE opening or reading any bytes from disk.
 */
export function isCredentialBlacklistedPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  for (const seg of segments) {
    if (CREDENTIAL_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return true
    }
  }
  const base = path.basename(targetPath).toLowerCase()
  if (!base) return false
  if (CREDENTIAL_EXACT_FILENAMES.has(base)) return true
  for (const re of CREDENTIAL_BASENAME_PATTERNS) {
    if (re.test(base)) return true
  }
  return false
}

function pickString(obj: Record<string, unknown> | null, keys: string[]): string | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return null
}

function parseTimestampMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Distinguish unix seconds vs milliseconds
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

function isCompactionJsonPayload(value: unknown): boolean {
  const obj = asRecord(value)
  if (!obj) return false
  const typeVal = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''
  if (
    typeVal === 'compaction' ||
    typeVal === 'context_compacted' ||
    typeVal === 'compaction_summary' ||
    typeVal === 'session_compaction' ||
    typeVal === 'compact_boundary' ||
    typeVal === 'compaction_metadata'
  ) {
    return true
  }
  if (
    'encrypted_content' in obj ||
    'compaction_metadata' in obj ||
    'compaction_summary' in obj ||
    'replacement_history' in obj ||
    ('compacted' in obj && ('token_count' in obj || 'summary' in obj || 'checkpoint' in obj))
  ) {
    return true
  }
  return false
}

function isToolSchemaEntry(value: unknown): boolean {
  const obj = asRecord(value)
  if (!obj) return false
  if ('input_schema' in obj || 'inputSchema' in obj) return true
  if ('function_declarations' in obj || 'tool_declarations' in obj || 'tool_schemas' in obj) {
    return true
  }
  const fnObj = asRecord(obj.function)
  if (fnObj && ('parameters' in fnObj || 'input_schema' in fnObj) && typeof fnObj.name === 'string') {
    return true
  }
  const params = asRecord(obj.parameters)
  if (
    params &&
    params.type === 'object' &&
    'properties' in params &&
    (typeof obj.name === 'string' || typeof obj.description === 'string')
  ) {
    return true
  }
  return false
}

function isToolSchemaJsonPayload(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((item) => isToolSchemaEntry(item))
  }
  const obj = asRecord(value)
  if (!obj) return false
  if (isToolSchemaEntry(obj)) return true
  if (Array.isArray(obj.tools) && obj.tools.length > 0 && obj.tools.every((t) => isToolSchemaEntry(t))) {
    return true
  }
  if (
    Array.isArray(obj.function_declarations) &&
    obj.function_declarations.length > 0
  ) {
    return true
  }
  return false
}

function findMatchingJsonEnd(
  text: string,
  startIndex: number,
  maxScanChars = MAX_EMBEDDED_JSON_BLOCK_CHARS
): { end: number; scanned: number; sawCloseChar: boolean } {
  const openChar = text[startIndex]
  const closeChar = openChar === '{' ? '}' : openChar === '[' ? ']' : ''
  if (!closeChar || maxScanChars <= 0) return { end: -1, scanned: 0, sawCloseChar: false }

  const limit = Math.min(text.length, startIndex + maxScanChars)
  let depth = 0
  let inString = false
  let escaped = false
  let sawCloseChar = false
  let i = startIndex
  for (; i < limit; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === openChar) {
      depth++
    } else if (ch === closeChar) {
      sawCloseChar = true
      depth--
      if (depth === 0) {
        return { end: i, scanned: i - startIndex + 1, sawCloseChar }
      }
    }
  }
  return { end: -1, scanned: i - startIndex, sawCloseChar }
}

function stripEmbeddedNoiseJsonBlocks(input: string, stats: CliHistoryCleanupStats): string {
  // 1) Strip fenced JSON/code blocks whose payload is compaction metadata or tool schema dumps
  const text = input.replace(/```(?:json|jsonc)?\s*\r?\n([\s\S]*?)```/gi, (match, body: string) => {
    const trimmed = body.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return match
    try {
      const parsed = JSON.parse(trimmed)
      if (isCompactionJsonPayload(parsed)) {
        stats.strippedCompactionBlocks += 1
        return ''
      }
      if (isToolSchemaJsonPayload(parsed)) {
        stats.strippedToolSchemaBlocks += 1
        return ''
      }
    } catch {
      // Not valid JSON; keep user content intact
    }
    return match
  })

  // 2) Strip standalone JSON objects/arrays in plain text with hard per-block and total scan budgets
  const outParts: string[] = []
  let lastCopyStart = 0
  let i = 0
  let remainingScanBudget = MAX_EMBEDDED_JSON_TOTAL_SCAN_CHARS
  let noCloseBrace = false
  let noCloseBracket = false

  while (i < text.length && remainingScanBudget > 0) {
    const ch = text[i]
    if ((ch === '{' && !noCloseBrace) || (ch === '[' && !noCloseBracket)) {
      const perBlockLimit = Math.min(MAX_EMBEDDED_JSON_BLOCK_CHARS, remainingScanBudget)
      const res = findMatchingJsonEnd(text, i, perBlockLimit)
      remainingScanBudget -= res.scanned

      if (res.end === -1) {
        if (!res.sawCloseChar && i + res.scanned >= text.length) {
          if (ch === '{') noCloseBrace = true
          else noCloseBracket = true
        }
        i++
        continue
      }

      if (res.end > i && res.end - i < MAX_EMBEDDED_JSON_BLOCK_CHARS) {
        const slice = text.slice(i, res.end + 1)
        const looksCandidate =
          slice.includes('"type"') ||
          slice.includes('"encrypted_content"') ||
          slice.includes('"compaction') ||
          slice.includes('"replacement_history"') ||
          slice.includes('"input_schema"') ||
          slice.includes('"inputSchema"') ||
          slice.includes('"function_declarations"') ||
          slice.includes('"tool_declarations"') ||
          slice.includes('"parameters"')
        if (looksCandidate) {
          try {
            const parsed = JSON.parse(slice)
            if (isCompactionJsonPayload(parsed)) {
              outParts.push(text.slice(lastCopyStart, i))
              stats.strippedCompactionBlocks += 1
              i = res.end + 1
              lastCopyStart = i
              continue
            }
            if (isToolSchemaJsonPayload(parsed)) {
              outParts.push(text.slice(lastCopyStart, i))
              stats.strippedToolSchemaBlocks += 1
              i = res.end + 1
              lastCopyStart = i
              continue
            }
          } catch {
            // Keep non-JSON text untouched
          }
        }
      }
    }
    i++
  }

  if (lastCopyStart < text.length) {
    outParts.push(text.slice(lastCopyStart))
  }
  return outParts.join('')
}

function extractCwdFromRawText(raw: string): string | null {
  const cwdMatch = raw.match(CWD_TAG_RE)
  if (cwdMatch?.[1]?.trim()) return cwdMatch[1].trim()
  const cmdDirMatch = raw.match(COMMAND_WORKDIR_LINE_RE)
  if (cmdDirMatch?.[1]?.trim()) return cmdDirMatch[1].trim()
  const wsMatch = raw.match(WORKSPACE_LINE_RE)
  if (wsMatch?.[1]?.trim()) return wsMatch[1].trim()
  return null
}

/**
 * Strips internal CLI control blocks (<system-reminder>, <environment_context>, compaction JSON,
 * and tool schema dumps) while preserving genuine user/assistant text.
 */
export function sanitizeImportedContent(raw: string): {
  text: string
  stats: CliHistoryCleanupStats
} {
  const stats = createEmptyCleanupStats()
  if (!raw) return { text: '', stats }

  let text = raw.replace(/\r\n/g, '\n')

  text = stripBalancedXmlBlocks(
    text,
    SYSTEM_REMINDER_OPEN_RE,
    () => {
      stats.strippedSystemReminders += 1
    },
    () => true
  )

  text = stripBalancedXmlBlocks(
    text,
    ENVIRONMENT_CONTEXT_OPEN_RE,
    () => {
      stats.strippedEnvironmentContexts += 1
    },
    (tagLower) =>
      ENVIRONMENT_CONTEXT_UNCLOSED_TAIL_TAGS.has(tagLower) || tagLower.startsWith('rule[')
  )

  text = stripBalancedXmlBlocks(text, COMPACTION_XML_OPEN_RE, () => {
    stats.strippedCompactionBlocks += 1
  })

  text = stripBalancedXmlBlocks(text, TOOL_SCHEMA_XML_OPEN_RE, () => {
    stats.strippedToolSchemaBlocks += 1
  })

  text = text.replace(USER_REQUEST_TAG_RE, '')
  text = stripEmbeddedNoiseJsonBlocks(text, stats)
  text = text.replace(/\n{3,}/g, '\n\n').trim()

  return { text, stats }
}

function extractTextFromContentValue(content: unknown): { text: string; thinking?: string } {
  if (typeof content === 'string') {
    return { text: content }
  }
  if (Array.isArray(content)) {
    const textParts: string[] = []
    const thinkingParts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        textParts.push(part)
        continue
      }
      const obj = asRecord(part)
      if (!obj) continue
      const partType = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''
      if (
        partType === 'thinking' ||
        partType === 'reasoning' ||
        partType === 'thought' ||
        obj.thought === true
      ) {
        const thoughtText = pickString(obj, ['thinking', 'text', 'summary'])
        if (thoughtText) thinkingParts.push(thoughtText)
        continue
      }
      if (
        partType === 'tool_use' ||
        partType === 'tool_result' ||
        partType === 'function_call' ||
        partType === 'function_call_output' ||
        partType === 'image' ||
        partType === 'input_image'
      ) {
        continue
      }
      const chunk = pickString(obj, ['text', 'content', 'value', 'output_text', 'input_text'])
      if (chunk) textParts.push(chunk)
    }
    return {
      text: textParts.join('\n'),
      thinking: thinkingParts.length > 0 ? thinkingParts.join('\n') : undefined
    }
  }
  const obj = asRecord(content)
  if (obj) {
    if (Array.isArray(obj.parts)) {
      return extractTextFromContentValue(obj.parts)
    }
    const text = pickString(obj, ['text', 'content', 'message'])
    if (text) return { text }
  }
  return { text: '' }
}

function normalizeRole(rawRole: unknown): 'user' | 'assistant' | 'noise' | null {
  if (typeof rawRole !== 'string') return null
  const r = rawRole.trim().toLowerCase()
  if (r === 'user' || r === 'human') return 'user'
  if (r === 'assistant' || r === 'model' || r === 'ai' || r === 'agent') return 'assistant'
  if (r === 'system' || r === 'developer' || r === 'tool' || r === 'function') return 'noise'
  return null
}

function normalizePathForMatch(rawPath: string): string {
  const resolved = path.resolve(rawPath).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function matchProjectByCwd(cwd: string | null, projects: Project[]): Project | null {
  if (!cwd || projects.length === 0) return null
  let normCwd: string
  try {
    normCwd = normalizePathForMatch(cwd)
  } catch {
    return null
  }
  let bestMatch: Project | null = null
  let bestLen = -1
  for (const project of projects) {
    let normRoot: string
    try {
      normRoot = normalizePathForMatch(project.rootPath)
    } catch {
      continue
    }
    if (!normRoot) continue
    if (normCwd === normRoot) {
      return project
    }
    if (normCwd.startsWith(`${normRoot}/`) && normRoot.length > bestLen) {
      bestMatch = project
      bestLen = normRoot.length
    }
  }
  return bestMatch
}

function deriveTitle(
  explicitTitle: string | null,
  messages: ParsedImportedMessage[],
  fileName: string
): string {
  if (explicitTitle && explicitTitle.trim()) {
    return explicitTitle.trim().slice(0, 80)
  }
  const firstUser = messages.find((m) => m.role === 'user')?.content ?? messages[0]?.content ?? ''
  const firstLine = firstUser
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find(Boolean)
  if (firstLine) {
    return firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine
  }
  const base = fileName.replace(/\.jsonl$/i, '').trim()
  return base ? `导入会话：${base.slice(0, 60)}` : '导入的历史会话'
}

function derivePreview(messages: ParsedImportedMessage[]): string {
  const sample = messages.find((m) => m.role === 'user') ?? messages[0]
  if (!sample) return ''
  const singleLine = sample.content.replace(/\s+/g, ' ').trim()
  return singleLine.length > 160 ? `${singleLine.slice(0, 160)}…` : singleLine
}

export function computeImportSourceHash(params: {
  externalSessionId: string | null
  rawContentSha256: string
}): string {
  const material = params.externalSessionId
    ? `v1|id:${params.externalSessionId}`
    : `v1|sha256:${params.rawContentSha256}`
  return crypto.createHash('sha256').update(material).digest('hex')
}

function inferEngineFromPath(sourcePath: string): EngineId | null {
  const norm = sourcePath.replace(/\\/g, '/').toLowerCase()
  if (norm.includes('/.codex/') || norm.includes('/codex/')) return 'codex'
  if (
    norm.includes('/antigravity') ||
    norm.includes('/.antigravity/') ||
    norm.includes('/agy/')
  ) {
    return 'agy'
  }
  return null
}

function inferExternalSessionIdFromPath(sourcePath: string): string | null {
  const norm = sourcePath.replace(/\\/g, '/')
  const brainMatch = norm.match(
    /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i
  )
  if (brainMatch?.[1]) {
    return brainMatch[1].trim() || null
  }
  return null
}

function unwrapMaybeJsonString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed)
      if (typeof decoded === 'string' && decoded.trim()) {
        return decoded.trim()
      }
    } catch {
      // Fall through to raw trimmed text
    }
  }
  return trimmed
}

function extractAgyToolCallSummary(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls)) return ''
  const parts: string[] = []
  for (const item of toolCalls) {
    const tc = asRecord(item)
    if (!tc) continue
    const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : ''
    const args = asRecord(tc.args)
    if (!args) continue
    if (name === 'notify_user') {
      const msg = unwrapMaybeJsonString(args.Message ?? args.message)
      if (msg) parts.push(msg)
    } else if (name === 'finish') {
      const summary = unwrapMaybeJsonString(args.summary)
      if (summary) parts.push(summary)
    }
  }
  return parts.join('\n\n')
}

export function parseCliHistoryJsonlContent(params: {
  content: string
  sourcePath: string
  fileSizeBytes: number
  fileMtimeMs: number
  engineHint?: EngineId
}): ParsedCliHistoryFile | null {
  const cleanedRaw = stripUtf8Bom(params.content)
  const rawContentSha256 = crypto.createHash('sha256').update(cleanedRaw, 'utf8').digest('hex')
  const lines = cleanedRaw.split(/\r?\n/)
  const stats = createEmptyCleanupStats()

  let detectedFormat: CliHistorySourceFormat | null = null
  let detectedEngine: EngineId | null = null
  let externalSessionId: string | null = null
  let explicitTitle: string | null = null
  let cwd: string | null = null
  let model: string | null = null
  let startedAt = Number.POSITIVE_INFINITY
  let updatedAt = 0

  const responseItemMessages: ParsedImportedMessage[] = []
  const eventStreamMessages: ParsedImportedMessage[] = []
  const genericMessages: ParsedImportedMessage[] = []

  const pushCleanMessage = (
    bucket: ParsedImportedMessage[],
    role: 'user' | 'assistant',
    rawText: string,
    rawThinking: string | undefined,
    ts: number
  ) => {
    if (!cwd) {
      const inferredCwd = extractCwdFromRawText(rawText)
      if (inferredCwd) cwd = inferredCwd
    }
    const sanitized = sanitizeImportedContent(rawText)
    mergeCleanupStats(stats, sanitized.stats)
    const sanitizedThinking = rawThinking ? sanitizeImportedContent(rawThinking) : null
    if (sanitizedThinking) {
      mergeCleanupStats(stats, sanitizedThinking.stats)
    }

    if (!sanitized.text) {
      stats.droppedNoiseRecords += 1
      return
    }

    // Deduplicate immediate consecutive identical messages (e.g. echoed turns)
    const prev = bucket[bucket.length - 1]
    if (prev && prev.role === role && prev.content === sanitized.text) {
      return
    }

    if (ts < startedAt) startedAt = ts
    if (ts > updatedAt) updatedAt = ts

    bucket.push({
      role,
      content: sanitized.text,
      ...(sanitizedThinking?.text ? { thinking: sanitizedThinking.text } : {}),
      createdAt: ts
    })
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim()
    if (!line) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }

    const obj = asRecord(parsed)
    if (!obj) continue

    const lineTs = parseTimestampMs(
      obj.timestamp ?? obj.createdAt ?? obj.created_at ?? obj.ts ?? obj.time,
      params.fileMtimeMs
    )
    const topType = typeof obj.type === 'string' ? obj.type.toLowerCase() : ''

    // Detect compaction or tool schema top-level records directly
    if (isCompactionJsonPayload(obj)) {
      stats.strippedCompactionBlocks += 1
      stats.droppedNoiseRecords += 1
      continue
    }
    if (isToolSchemaJsonPayload(obj)) {
      stats.strippedToolSchemaBlocks += 1
      stats.droppedNoiseRecords += 1
      continue
    }

    // Extract common metadata hints
    const payload = asRecord(obj.payload)
    if (!externalSessionId) {
      externalSessionId =
        pickString(obj, ['session_id', 'sessionId', 'thread_id', 'threadId', 'conversation_id', 'conversationId']) ??
        pickString(payload, ['id', 'session_id', 'sessionId', 'thread_id', 'conversation_id'])
    }
    if (!explicitTitle) {
      explicitTitle =
        pickString(obj, ['title', 'sessionTitle', 'session_title']) ??
        pickString(payload, ['title', 'session_title'])
    }
    if (!cwd) {
      cwd =
        pickString(obj, ['cwd', 'workspace', 'projectPath', 'project_path', 'workingDirectory']) ??
        pickString(payload, ['cwd', 'workspace', 'projectPath', 'working_directory'])
    }
    if (!model) {
      model =
        pickString(obj, ['model', 'model_name', 'modelName']) ??
        pickString(payload, ['model', 'model_name', 'modelName'])
    }

    // Engine detection hints
    const engineStr = (
      pickString(obj, ['engine', 'originator', 'client', 'source']) ??
      pickString(payload, ['engine', 'originator', 'source']) ??
      ''
    ).toLowerCase()
    if (!detectedEngine) {
      if (engineStr.includes('codex')) detectedEngine = 'codex'
      else if (engineStr.includes('agy') || engineStr.includes('antigravity')) detectedEngine = 'agy'
    }

    // ---- Format A: Codex session JSONL ----
    if (topType === 'session_meta') {
      detectedFormat = 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      if (lineTs < startedAt) startedAt = lineTs
      if (lineTs > updatedAt) updatedAt = lineTs
      continue
    }
    if (topType === 'turn_context' || topType === 'token_count' || topType === 'rate_limits') {
      detectedFormat = detectedFormat ?? 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      stats.droppedNoiseRecords += 1
      continue
    }
    if (topType === 'response_item' && payload) {
      detectedFormat = 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      if (isCompactionJsonPayload(payload)) {
        stats.strippedCompactionBlocks += 1
        stats.droppedNoiseRecords += 1
        continue
      }
      if (isToolSchemaJsonPayload(payload)) {
        stats.strippedToolSchemaBlocks += 1
        stats.droppedNoiseRecords += 1
        continue
      }
      const pType = typeof payload.type === 'string' ? payload.type.toLowerCase() : ''
      if (pType === 'message') {
        const role = normalizeRole(payload.role)
        if (role === 'user' || role === 'assistant') {
          const extracted = extractTextFromContentValue(payload.content)
          pushCleanMessage(responseItemMessages, role, extracted.text, extracted.thinking, lineTs)
        } else {
          stats.droppedNoiseRecords += 1
        }
      } else {
        stats.droppedNoiseRecords += 1
      }
      continue
    }
    if (topType === 'event_msg' && payload) {
      detectedFormat = detectedFormat ?? 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      if (isCompactionJsonPayload(payload)) {
        stats.strippedCompactionBlocks += 1
        stats.droppedNoiseRecords += 1
        continue
      }
      const pType = typeof payload.type === 'string' ? payload.type.toLowerCase() : ''
      if (pType === 'user_message') {
        const msg = pickString(payload, ['message', 'text', 'content']) ?? ''
        pushCleanMessage(eventStreamMessages, 'user', msg, undefined, lineTs)
      } else if (pType === 'agent_message' || pType === 'assistant_message') {
        const msg = pickString(payload, ['message', 'text', 'content']) ?? ''
        pushCleanMessage(eventStreamMessages, 'assistant', msg, undefined, lineTs)
      } else {
        stats.droppedNoiseRecords += 1
      }
      continue
    }

    // Codex exec --json format (`thread.started` / `item.completed`)
    if (topType === 'thread.started') {
      detectedFormat = 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      continue
    }
    if (topType === 'item.completed') {
      detectedFormat = 'codex-session'
      detectedEngine = detectedEngine ?? 'codex'
      const item = asRecord(obj.item)
      const itemType = typeof item?.type === 'string' ? item.type.toLowerCase() : ''
      if (item && (itemType === 'agent_message' || itemType === 'assistant_message')) {
        const extracted = extractTextFromContentValue(item.text ?? item.content)
        pushCleanMessage(eventStreamMessages, 'assistant', extracted.text, extracted.thinking, lineTs)
      } else if (item && itemType === 'user_message') {
        const extracted = extractTextFromContentValue(item.text ?? item.content)
        pushCleanMessage(eventStreamMessages, 'user', extracted.text, extracted.thinking, lineTs)
      } else {
        stats.droppedNoiseRecords += 1
      }
      continue
    }

    // ---- Format B: Antigravity step-log transcript (USER_INPUT / PLANNER_RESPONSE) ----
    if (topType === 'user_input') {
      detectedFormat = 'agy-transcript'
      detectedEngine = detectedEngine ?? 'agy'
      const extracted = extractTextFromContentValue(obj.content ?? obj.text ?? obj.message)
      pushCleanMessage(genericMessages, 'user', extracted.text, undefined, lineTs)
      continue
    }
    if (topType === 'planner_response') {
      detectedFormat = 'agy-transcript'
      detectedEngine = detectedEngine ?? 'agy'
      const extracted = extractTextFromContentValue(obj.content ?? obj.response ?? obj.text)
      const fallbackToolSummary = extracted.text ? '' : extractAgyToolCallSummary(obj.tool_calls)
      const assistantText = extracted.text || fallbackToolSummary
      const explicitThinking = pickString(obj, ['thinking', 'reasoning']) ?? extracted.thinking
      if (assistantText) {
        pushCleanMessage(genericMessages, 'assistant', assistantText, explicitThinking, lineTs)
      } else {
        stats.droppedNoiseRecords += 1
      }
      continue
    }
    if (
      (topType === 'generic' || topType === 'error_message' || topType === 'system_message') &&
      ('step_index' in obj || typeof obj.source === 'string')
    ) {
      detectedFormat = detectedFormat ?? 'agy-transcript'
      detectedEngine = detectedEngine ?? 'agy'
      stats.droppedNoiseRecords += 1
      continue
    }

    // ---- Format B2 / C: Antigravity role transcript or Generic JSONL ----
    if (
      topType === 'session_start' ||
      topType === 'metadata' ||
      topType === 'init' ||
      topType === 'session_header'
    ) {
      if ('conversationId' in obj || 'conversation_id' in obj) {
        detectedFormat = detectedFormat ?? 'agy-transcript'
        detectedEngine = detectedEngine ?? 'agy'
      }
      if (lineTs < startedAt) startedAt = lineTs
      if (lineTs > updatedAt) updatedAt = lineTs
      continue
    }

    // Nested `{ message: { role, content } }` wrapper (common in CLI transcripts)
    const nestedMsg = asRecord(obj.message)
    const roleCandidate = normalizeRole(
      obj.role ?? nestedMsg?.role ?? (topType === 'user' || topType === 'assistant' ? topType : null)
    )

    if (roleCandidate === 'noise') {
      stats.droppedNoiseRecords += 1
      continue
    }

    if (roleCandidate === 'user' || roleCandidate === 'assistant') {
      if ('conversationId' in obj || 'conversation_id' in obj || 'parts' in obj) {
        detectedFormat = detectedFormat ?? 'agy-transcript'
        detectedEngine = detectedEngine ?? 'agy'
      }
      const contentSource =
        obj.content !== undefined
          ? obj.content
          : obj.parts !== undefined
            ? obj.parts
            : obj.text !== undefined
              ? obj.text
              : nestedMsg?.content !== undefined
                ? nestedMsg.content
                : nestedMsg?.text !== undefined
                  ? nestedMsg.text
                  : obj.message
      const extracted = extractTextFromContentValue(contentSource)
      const explicitThinking =
        pickString(obj, ['thinking', 'reasoning']) ?? pickString(nestedMsg, ['thinking', 'reasoning'])
      pushCleanMessage(
        genericMessages,
        roleCandidate,
        extracted.text,
        explicitThinking ?? extracted.thinking,
        lineTs
      )
      continue
    }

    stats.droppedNoiseRecords += 1
  }

  // Pick canonical message stream without duplicating Codex response_item + event_msg pairs
  const messages =
    responseItemMessages.length > 0
      ? responseItemMessages
      : eventStreamMessages.length > 0
        ? eventStreamMessages
        : genericMessages

  if (messages.length === 0) {
    return null
  }

  const finalEngine: EngineId =
    detectedEngine ?? params.engineHint ?? inferEngineFromPath(params.sourcePath) ?? 'codex'
  const finalFormat: CliHistorySourceFormat =
    detectedFormat ?? (finalEngine === 'agy' ? 'agy-transcript' : 'generic-jsonl')
  const fileName = path.basename(params.sourcePath)
  const resolvedStartedAt = Number.isFinite(startedAt) ? startedAt : params.fileMtimeMs
  const resolvedUpdatedAt = updatedAt > 0 ? updatedAt : params.fileMtimeMs
  const resolvedExternalSessionId =
    externalSessionId ?? inferExternalSessionIdFromPath(params.sourcePath)
  const importSourceHash = computeImportSourceHash({
    externalSessionId: resolvedExternalSessionId,
    rawContentSha256
  })

  return {
    importSourceHash,
    engine: finalEngine,
    sourceFormat: finalFormat,
    sourcePath: path.resolve(params.sourcePath),
    fileName,
    fileSizeBytes: params.fileSizeBytes,
    externalSessionId: resolvedExternalSessionId,
    title: deriveTitle(explicitTitle, messages, fileName),
    previewText: derivePreview(messages),
    cwd,
    model,
    startedAt: resolvedStartedAt,
    updatedAt: resolvedUpdatedAt,
    messages,
    cleanupStats: stats
  }
}

export class CliHistoryImportService {
  private readonly homeDir: string
  private readonly appDataDir: string | null
  private readonly defaultRootsOverride?: CliHistoryDefaultRoot[]
  private readonly maxFileBytes: number
  private readonly maxScanDepth: number
  private readonly maxScanFiles: number
  private readonly now: () => number

  constructor(
    private readonly repo: PatchbayRepository,
    private readonly messageStore: SessionMessageStore,
    options?: CliHistoryImportServiceOptions
  ) {
    this.homeDir = options?.homeDir ?? os.homedir()
    this.appDataDir =
      options?.appDataDir !== undefined
        ? options.appDataDir
        : options?.homeDir
          ? null
          : process.env.APPDATA ?? null
    this.defaultRootsOverride = options?.defaultRoots
    this.maxFileBytes = Math.max(
      1024,
      options?.maxFileBytes ?? DEFAULT_CLI_HISTORY_MAX_FILE_BYTES
    )
    this.maxScanDepth = Math.max(1, options?.maxScanDepth ?? DEFAULT_CLI_HISTORY_MAX_SCAN_DEPTH)
    this.maxScanFiles = Math.max(1, options?.maxScanFiles ?? DEFAULT_CLI_HISTORY_MAX_SCAN_FILES)
    this.now = options?.now ?? (() => Date.now())
  }

  private getDefaultRoots(): CliHistoryDefaultRoot[] {
    if (this.defaultRootsOverride) {
      return this.defaultRootsOverride
    }
    const roots: CliHistoryDefaultRoot[] = [
      { path: path.join(this.homeDir, '.codex', 'sessions'), engineHint: 'codex' },
      { path: path.join(this.homeDir, '.gemini', 'antigravity-cli', 'brain'), engineHint: 'agy' },
      { path: path.join(this.homeDir, '.antigravity', 'sessions'), engineHint: 'agy' },
      { path: path.join(this.homeDir, '.gemini', 'antigravity', 'sessions'), engineHint: 'agy' }
    ]
    if (this.appDataDir) {
      roots.push({
        path: path.join(this.appDataDir, 'antigravity', 'sessions'),
        engineHint: 'agy'
      })
    }
    return roots
  }

  private async buildImportedHashIndex(): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const sessions = this.repo.listSessions()
    const metas = await mapWithConcurrency(
      sessions,
      CLI_HISTORY_META_CONCURRENCY,
      async (session) => ({
        sessionId: session.id,
        meta: await this.messageStore.readMetaAsync(session.id)
      })
    )
    for (const { sessionId, meta } of metas) {
      if (meta?.importSourceHash) {
        map.set(meta.importSourceHash, sessionId)
      }
    }
    return map
  }

  private async collectFilesFromRoot(
    targetPath: string,
    engineHint: EngineId | undefined,
    skipped: CliHistoryScanSkippedItem[],
    collected: Array<{ filePath: string; engineHint?: EngineId }>,
    visitedDirs: Set<string>,
    depth: number
  ): Promise<void> {
    if (collected.length >= this.maxScanFiles || depth > this.maxScanDepth) return

    const resolved = path.resolve(targetPath)
    if (isCredentialBlacklistedPath(resolved)) {
      skipped.push({
        path: resolved,
        reason: 'credential-blacklist',
        detail: '命中凭据文件黑名单，已严格跳过读取'
      })
      return
    }

    let lstat: fs.Stats
    try {
      lstat = await fs.promises.lstat(resolved)
    } catch (err) {
      skipped.push({
        path: resolved,
        reason: 'unreadable',
        detail: err instanceof Error ? err.message : String(err)
      })
      return
    }

    if (lstat.isSymbolicLink()) {
      let realPath: string
      try {
        realPath = await fs.promises.realpath(resolved)
      } catch (err) {
        skipped.push({
          path: resolved,
          reason: 'unreadable',
          detail: err instanceof Error ? err.message : String(err)
        })
        return
      }
      if (isCredentialBlacklistedPath(realPath)) {
        skipped.push({
          path: resolved,
          reason: 'credential-blacklist',
          detail: '符号链接指向凭据黑名单路径，已严格跳过'
        })
        return
      }
      try {
        lstat = await fs.promises.stat(realPath)
      } catch (err) {
        skipped.push({
          path: resolved,
          reason: 'unreadable',
          detail: err instanceof Error ? err.message : String(err)
        })
        return
      }
    }

    if (lstat.isFile()) {
      if (lstat.size > this.maxFileBytes) {
        skipped.push({
          path: resolved,
          reason: 'too-large',
          detail: `文件体积超过上限（${Math.round(this.maxFileBytes / (1024 * 1024))} MB），已跳过防内存溢出`
        })
        return
      }
      collected.push({ filePath: resolved, engineHint })
      return
    }

    if (!lstat.isDirectory()) return

    const dirKey = normalizePathForMatch(resolved)
    if (visitedDirs.has(dirKey)) return
    visitedDirs.add(dirKey)

    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(resolved, { withFileTypes: true })
    } catch (err) {
      skipped.push({
        path: resolved,
        reason: 'unreadable',
        detail: err instanceof Error ? err.message : String(err)
      })
      return
    }

    const entryNames = new Set(entries.map((e) => e.name.toLowerCase()))
    const hasCompactTranscript = entryNames.has('transcript.jsonl')
    const hasTranscriptLog = hasCompactTranscript || entryNames.has('transcript_full.jsonl')

    for (const entry of entries) {
      if (collected.length >= this.maxScanFiles) break
      const childPath = path.join(resolved, entry.name)
      const lowerName = entry.name.toLowerCase()

      try {
        if (isCredentialBlacklistedPath(childPath)) {
          skipped.push({
            path: childPath,
            reason: 'credential-blacklist',
            detail: '命中凭据文件黑名单，已严格跳过读取'
          })
          continue
        }

        if (entry.isDirectory()) {
          if (lowerName === 'node_modules' || lowerName === '.git' || lowerName === '.svn') {
            continue
          }
          if (hasTranscriptLog && lowerName === 'chunks') {
            continue
          }
          await this.collectFilesFromRoot(
            childPath,
            engineHint,
            skipped,
            collected,
            visitedDirs,
            depth + 1
          )
          continue
        }

        if (entry.isSymbolicLink()) {
          let realChild: string
          try {
            realChild = await fs.promises.realpath(childPath)
          } catch (err) {
            skipped.push({
              path: childPath,
              reason: 'unreadable',
              detail: err instanceof Error ? err.message : String(err)
            })
            continue
          }
          if (isCredentialBlacklistedPath(realChild)) {
            skipped.push({
              path: childPath,
              reason: 'credential-blacklist',
              detail: '符号链接指向凭据黑名单路径，已严格跳过'
            })
            continue
          }
          if (lowerName.endsWith('.jsonl')) {
            await this.collectFilesFromRoot(
              childPath,
              engineHint,
              skipped,
              collected,
              visitedDirs,
              depth + 1
            )
          }
          continue
        }

        if (!entry.isFile() || !lowerName.endsWith('.jsonl')) {
          continue
        }
        if (hasCompactTranscript && lowerName === 'transcript_full.jsonl') {
          continue
        }

        let stat: fs.Stats
        try {
          stat = await fs.promises.stat(childPath)
        } catch (err) {
          skipped.push({
            path: childPath,
            reason: 'unreadable',
            detail: err instanceof Error ? err.message : String(err)
          })
          continue
        }

        if (stat.size > this.maxFileBytes) {
          skipped.push({
            path: childPath,
            reason: 'too-large',
            detail: `文件体积超过上限（${Math.round(this.maxFileBytes / (1024 * 1024))} MB），已跳过防内存溢出`
          })
          continue
        }

        collected.push({ filePath: path.resolve(childPath), engineHint })
      } catch (err) {
        skipped.push({
          path: childPath,
          reason: 'unreadable',
          detail: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  private async readAndParseSingleFile(
    filePath: string,
    engineHint?: EngineId
  ): Promise<
    | { ok: true; parsed: ParsedCliHistoryFile }
    | { ok: false; skip: CliHistoryScanSkippedItem }
  > {
    const resolved = path.resolve(filePath)
    if (isCredentialBlacklistedPath(resolved)) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'credential-blacklist',
          detail: '命中凭据文件黑名单，已严格跳过读取'
        }
      }
    }

    let lstat: fs.Stats
    try {
      lstat = await fs.promises.lstat(resolved)
      if (lstat.isSymbolicLink()) {
        const real = await fs.promises.realpath(resolved)
        if (isCredentialBlacklistedPath(real)) {
          return {
            ok: false,
            skip: {
              path: resolved,
              reason: 'credential-blacklist',
              detail: '符号链接指向凭据黑名单路径，已严格跳过'
            }
          }
        }
        lstat = await fs.promises.stat(real)
      }
    } catch (err) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'unreadable',
          detail: err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (!lstat.isFile()) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'unreadable',
          detail: '目标路径不是普通文件'
        }
      }
    }

    if (lstat.size === 0) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'empty-or-unsupported',
          detail: '文件为空（0 字节），已跳过'
        }
      }
    }

    if (lstat.size > this.maxFileBytes) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'too-large',
          detail: `文件体积超过上限（${Math.round(this.maxFileBytes / (1024 * 1024))} MB），已跳过防内存溢出`
        }
      }
    }

    let rawBuf: Buffer
    try {
      rawBuf = await fs.promises.readFile(resolved)
    } catch (err) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'unreadable',
          detail: err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (rawBuf.length === 0) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'empty-or-unsupported',
          detail: '文件为空（0 字节），已跳过'
        }
      }
    }

    if (rawBuf.includes(0)) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'empty-or-unsupported',
          detail: '检测到二进制或损坏文件内容，已跳过'
        }
      }
    }

    let parsed: ParsedCliHistoryFile | null
    try {
      const rawContent = rawBuf.toString('utf8')
      parsed = parseCliHistoryJsonlContent({
        content: rawContent,
        sourcePath: resolved,
        fileSizeBytes: lstat.size,
        fileMtimeMs: Math.round(lstat.mtimeMs),
        engineHint
      })
    } catch (err) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'unreadable',
          detail: `解析单文件异常（已隔离跳过）：${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
    if (!parsed) {
      return {
        ok: false,
        skip: {
          path: resolved,
          reason: 'empty-or-unsupported',
          detail: '未解析到有效的用户/助手对话记录'
        }
      }
    }

    return { ok: true, parsed }
  }

  /**
   * Read-only scan of default local CLI history directories or a user-specified directory/file.
   */
  async scan(input?: CliHistoryScanInput): Promise<CliHistoryScanResult> {
    const scannedAt = this.now()
    const scannedRoots: string[] = []
    const skipped: CliHistoryScanSkippedItem[] = []
    const collected: Array<{ filePath: string; engineHint?: EngineId }> = []
    const visitedDirs = new Set<string>()

    const customFile = input?.customFile?.trim() || null
    const customDir = input?.customDir?.trim() || null

    if (customFile || customDir) {
      const target = path.resolve(customFile ?? customDir!)
      if (!isCredentialBlacklistedPath(target) && !(await pathExists(target))) {
        throw new Error(`指定的历史会话路径不存在：${target}`)
      }
      scannedRoots.push(target)
      await this.collectFilesFromRoot(target, undefined, skipped, collected, visitedDirs, 0)
    } else {
      for (const root of this.getDefaultRoots()) {
        const resolved = path.resolve(root.path)
        try {
          if (!(await pathExists(resolved))) {
            // Missing default CLI directories are silently skipped without errors
            continue
          }
          scannedRoots.push(resolved)
          await this.collectFilesFromRoot(resolved, root.engineHint, skipped, collected, visitedDirs, 0)
        } catch (err) {
          skipped.push({
            path: resolved,
            reason: 'unreadable',
            detail: err instanceof Error ? err.message : String(err)
          })
        }
      }
    }

    const projects = this.repo.listProjects()
    const importedByHash = await this.buildImportedHashIndex()
    const seenHashes = new Set<string>()
    const candidates: CliHistoryCandidate[] = []

    const parsedItems = await mapWithConcurrency(
      collected,
      CLI_HISTORY_PARSE_CONCURRENCY,
      async (item) => {
        try {
          return {
            filePath: item.filePath,
            res: await this.readAndParseSingleFile(item.filePath, item.engineHint)
          }
        } catch (err) {
          return {
            filePath: item.filePath,
            res: {
              ok: false as const,
              skip: {
                path: item.filePath,
                reason: 'unreadable' as const,
                detail: err instanceof Error ? err.message : String(err)
              }
            }
          }
        }
      }
    )

    for (const { res } of parsedItems) {
      if (!res.ok) {
        skipped.push(res.skip)
        continue
      }
      const parsed = res.parsed
      if (seenHashes.has(parsed.importSourceHash)) {
        continue
      }
      seenHashes.add(parsed.importSourceHash)

      const matchedProject = matchProjectByCwd(parsed.cwd, projects)
      const importedSessionId = importedByHash.get(parsed.importSourceHash) ?? null
      const userMessageCount = parsed.messages.filter((m) => m.role === 'user').length
      const assistantMessageCount = parsed.messages.length - userMessageCount

      candidates.push({
        importSourceHash: parsed.importSourceHash,
        engine: parsed.engine,
        sourceFormat: parsed.sourceFormat,
        sourcePath: parsed.sourcePath,
        fileName: parsed.fileName,
        fileSizeBytes: parsed.fileSizeBytes,
        externalSessionId: parsed.externalSessionId,
        title: parsed.title,
        previewText: parsed.previewText,
        cwd: parsed.cwd,
        model: parsed.model,
        messageCount: parsed.messages.length,
        userMessageCount,
        assistantMessageCount,
        startedAt: parsed.startedAt,
        updatedAt: parsed.updatedAt,
        matchedProjectId: matchedProject?.id ?? null,
        matchedProjectName: matchedProject?.name ?? null,
        alreadyImported: importedSessionId !== null,
        importedSessionId,
        cleanupStats: parsed.cleanupStats
      })
    }

    candidates.sort((a, b) => b.updatedAt - a.updatedAt)

    return {
      scannedAt,
      scannedRoots,
      candidates,
      skipped
    }
  }

  /**
   * Imports selected CLI history files into Patchbay as clean, deduplicated read-only reference sessions.
   * Never mutates source CLI files or target project workspaces.
   */
  async importSessions(input: CliHistoryImportInput): Promise<CliHistoryImportResult> {
    const items = Array.isArray(input?.items) ? input.items : []
    const archiveByDefault = input?.archiveByDefault !== false
    const importedByHash = await this.buildImportedHashIndex()
    const results: CliHistoryImportedItemResult[] = []

    let importedCount = 0
    let duplicateSkippedCount = 0
    let errorCount = 0

    for (const item of items) {
      const sourcePath = typeof item.sourcePath === 'string' ? item.sourcePath.trim() : ''
      const projectId = typeof item.projectId === 'string' ? item.projectId.trim() : ''
      try {
        if (!sourcePath) {
          errorCount += 1
          results.push({
            sourcePath: '',
            importSourceHash: item.importSourceHash ?? '',
            status: 'error',
            error: '缺少源历史文件路径'
          })
          continue
        }

        const project = this.repo.getProject(projectId)
        if (!project) {
          errorCount += 1
          results.push({
            sourcePath,
            importSourceHash: item.importSourceHash ?? '',
            status: 'error',
            error: `目标项目不存在：${projectId || '(未选择)'}`
          })
          continue
        }

        const parsedRes = await this.readAndParseSingleFile(sourcePath, item.engine)
        if (!parsedRes.ok) {
          errorCount += 1
          results.push({
            sourcePath: path.resolve(sourcePath),
            importSourceHash: item.importSourceHash ?? '',
            status: 'error',
            error: parsedRes.skip.detail
          })
          continue
        }

        const parsed = parsedRes.parsed
        const existingSessionId = importedByHash.get(parsed.importSourceHash)
        if (existingSessionId) {
          duplicateSkippedCount += 1
          results.push({
            sourcePath: parsed.sourcePath,
            importSourceHash: parsed.importSourceHash,
            status: 'skipped-duplicate',
            sessionId: existingSessionId,
            projectId: project.id,
            title: parsed.title,
            messageCount: parsed.messages.length,
            cleanupStats: parsed.cleanupStats
          })
          continue
        }

        const now = this.now()
        const finalEngine: EngineId =
          item.engine === 'agy' || item.engine === 'codex' ? item.engine : parsed.engine
        const finalTitle = item.title?.trim() || parsed.title
        const shouldArchive =
          item.archiveOnImport !== undefined ? item.archiveOnImport : archiveByDefault
        const tags = [
          IMPORTED_SESSION_TAG,
          ...(Array.isArray(item.tags) ? item.tags : [])
        ]
          .map((t) => t.trim())
          .filter(Boolean)

        let createdSessionId: string | null = null
        try {
          const created = this.repo.createSession({
            projectId: project.id,
            title: finalTitle,
            engine: finalEngine,
            model: parsed.model,
            mode: 'read-only'
          })
          createdSessionId = created.id

          const updated = this.repo.updateSession(created.id, {
            tags: [...new Set(tags)],
            archivedAt: shouldArchive ? now : null,
            lastActiveAt: parsed.updatedAt || now,
            unread: false,
            status: 'idle'
          })

          const chatMessages: ChatMessage[] = parsed.messages.map((msg) => ({
            id: crypto.randomUUID(),
            sessionId: updated.id,
            role: msg.role,
            content: msg.content,
            ...(msg.thinking ? { thinking: msg.thinking } : {}),
            createdAt: msg.createdAt
          }))

          this.messageStore.saveMessages(updated.id, chatMessages)
          this.messageStore.writeMeta(updated, {
            importSourceHash: parsed.importSourceHash,
            importedFromPath: parsed.sourcePath,
            importedAt: now
          })

          importedByHash.set(parsed.importSourceHash, updated.id)
          importedCount += 1
          results.push({
            sourcePath: parsed.sourcePath,
            importSourceHash: parsed.importSourceHash,
            status: 'imported',
            sessionId: updated.id,
            projectId: updated.projectId,
            title: updated.title,
            messageCount: chatMessages.length,
            cleanupStats: parsed.cleanupStats
          })
        } catch (persistErr) {
          if (createdSessionId) {
            try {
              this.repo.deleteSession(createdSessionId)
            } catch {
              // ignore rollback error
            }
          }
          throw persistErr
        }
      } catch (err) {
        errorCount += 1
        results.push({
          sourcePath,
          importSourceHash: item.importSourceHash ?? '',
          status: 'error',
          error: err instanceof Error ? err.message : String(err)
        })
      }
    }

    return {
      importedCount,
      duplicateSkippedCount,
      errorCount,
      results
    }
  }
}
